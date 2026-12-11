import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import {
  collectAstroFiles,
  jsPath,
  jsPathArray,
  jsStr,
  pjsrSafeCloseWindowSnippet,
} from '../pjsr-helpers/builders.js';
import { scanAstroFrame } from '../pjsr-helpers/fits-scanner.js';
import type { ScannedFrame } from '../types.js';
import { errText, getErrorMessage, okText } from './common.js';

const DEFAULT_SIGMA_LOW = 4.0;
const DEFAULT_SIGMA_HIGH = 3.0;
const MIN_FRAMES_FOR_WINSORIZED_CAL = 6;
const MIN_FRAMES_FOR_LIGHT_REJECTION = 4;
const MAX_OUTPUT_PEDESTAL = 1000;
const DEFAULT_COSMETIC_SIGMA = 3.0;
const DEFAULT_PIXEL_SCALE_ARCSEC = 1.0;
const DEFAULT_LN_SCALE = 1024;
const MAX_STAR_NOISE_REDUCTION_RADIUS = 50;
const MAX_STAR_STRUCTURE_LAYERS = 8;
const MIN_RANSAC_TOLERANCE = 0.1;
const MAX_RANSAC_TOLERANCE = 8;
const MIN_LN_SCALE = 128;
const MAX_LN_SCALE = 4096;
const DEFAULT_DRIZZLE_SCALE = 2.0;
const MIN_DRIZZLE_SCALE = 1.0;
const MAX_DRIZZLE_SCALE = 3.0;
const DEFAULT_DRIZZLE_DROP_SHRINK = 0.9;
const MIN_DRIZZLE_DROP_SHRINK = 0.1;

export interface DatasetScanSummary {
  rootDir: string;
  totalFiles: number;
  countsByType: Record<string, number>;
  lightsByFilter: Record<string, string[]>;
  flatsByFilter: Record<string, string[]>;
  darks: string[];
  darksByExposureSec: Record<string, string[]>;
  lightExposuresSec: number[];
  biases: string[];
  detectedBayerPatterns: string[];
  detectedObjects: string[];
  warnings: string[];
  frames: ScannedFrame[];
}

async function collectFilesByExtension(dirPath: string, targetExt: string): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files: string[] = [];
  const lowerExt = targetExt.toLowerCase();

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    if (extname(entry.name).toLowerCase() === lowerExt) {
      files.push(join(dirPath, entry.name));
    }
  }

  files.sort((a, b) => a.localeCompare(b));

  return files;
}

function replaceExtension(filePath: string, newExt: string): string {
  const currentExt = extname(filePath);

  if (!currentExt) {
    return `${filePath}${newExt}`;
  }

  return `${filePath.slice(0, -currentExt.length)}${newExt}`;
}

export async function scanRawDataset(
  rootDir: string,
  recursive = true
): Promise<DatasetScanSummary> {
  const files = await collectAstroFiles(rootDir, recursive);
  const frames: ScannedFrame[] = [];

  for (const filePath of files) {
    frames.push(await scanAstroFrame(filePath));
  }

  const countsByType: Record<string, number> = {
    light: 0,
    dark: 0,
    flat: 0,
    bias: 0,
    unknown: 0,
  };
  const lightsByFilter: Record<string, string[]> = {};
  const flatsByFilter: Record<string, string[]> = {};
  const darks: string[] = [];
  const darksByExposureSec: Record<string, string[]> = {};
  const lightExposureSet = new Set<number>();
  const biases: string[] = [];
  const bayerSet = new Set<string>();
  const objectSet = new Set<string>();

  for (const frame of frames) {
    countsByType[frame.frameType] = (countsByType[frame.frameType] || 0) + 1;

    if (frame.bayerPattern) {
      bayerSet.add(frame.bayerPattern);
    }

    if (frame.objectName) {
      objectSet.add(frame.objectName);
    }

    if (frame.frameType === 'light') {
      lightsByFilter[frame.filter] = lightsByFilter[frame.filter] || [];
      lightsByFilter[frame.filter].push(frame.filePath);

      if (frame.exposureSec !== null) {
        lightExposureSet.add(Math.round(frame.exposureSec));
      }
    } else if (frame.frameType === 'flat') {
      flatsByFilter[frame.filter] = flatsByFilter[frame.filter] || [];
      flatsByFilter[frame.filter].push(frame.filePath);
    } else if (frame.frameType === 'dark') {
      darks.push(frame.filePath);
      const expKey = frame.exposureSec !== null ? `${Math.round(frame.exposureSec)}s` : 'unknown';
      darksByExposureSec[expKey] = darksByExposureSec[expKey] || [];
      darksByExposureSec[expKey].push(frame.filePath);
    } else if (frame.frameType === 'bias') {
      biases.push(frame.filePath);
    }
  }

  const warnings: string[] = [];

  if (countsByType.light === 0) {
    warnings.push('No light frames detected (check IMAGETYP header or folder names).');
  }

  if (darks.length === 0) {
    warnings.push('No dark frames found; calibration will proceed without master dark.');
  }

  if (biases.length === 0) {
    warnings.push('No bias frames found; calibration will proceed without master bias.');
  }

  for (const flt of Object.keys(lightsByFilter)) {
    if (!flatsByFilter[flt] || flatsByFilter[flt].length === 0) {
      warnings.push(`No flat frames matched filter '${flt}'.`);
    }
  }

  return {
    rootDir,
    totalFiles: frames.length,
    countsByType,
    lightsByFilter,
    flatsByFilter,
    darks,
    darksByExposureSec,
    lightExposuresSec: Array.from(lightExposureSet).sort((a, b) => a - b),
    biases,
    detectedBayerPatterns: Array.from(bayerSet),
    detectedObjects: Array.from(objectSet),
    warnings,
    frames,
  };
}

export async function runIntegrateCalibrationMaster(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    outputPath: string;
    masterType: 'bias' | 'dark' | 'flat';
    sigmaLow?: number;
    sigmaHigh?: number;
  }
): Promise<{ outputPath: string; frameCount: number }> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  const sigmaLow = params.sigmaLow ?? DEFAULT_SIGMA_LOW;
  const sigmaHigh = params.sigmaHigh ?? DEFAULT_SIGMA_HIGH;
  const isFlat = params.masterType === 'flat';

  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
      var P = new ImageIntegration;
      P.images = files.map(function(f) { return [true, f, '', '']; });
      P.combination = ImageIntegration.Average;
      P.weightMode = ImageIntegration.DontCare;
      P.normalization = ${isFlat ? 'ImageIntegration.Multiplicative' : 'ImageIntegration.NoNormalization'};
      P.rejection = files.length >= ${MIN_FRAMES_FOR_WINSORIZED_CAL} ? ImageIntegration.WinsorizedSigmaClip : ImageIntegration.PercentileClip;
      P.rejectionNormalization = ${isFlat ? 'ImageIntegration.EqualizeFluxes' : 'ImageIntegration.NoRejectionNormalization'};
      P.sigmaLow = ${sigmaLow};
      P.sigmaHigh = ${sigmaHigh};
      P.generateRejectionMaps = false;
      P.generateDrizzleData = false;
      P.evaluateSNR = false;
      P.noGUIMessages = true;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('ImageIntegration failed for calibration master.');

      var newWin = P.integrationImageId ? ImageWindow.windowById(P.integrationImageId) : null;
      if (!newWin || newWin.isNull) {
        var afterWs = ImageWindow.windows;
        for (var i = 0; i < afterWs.length; ++i) {
          if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
            newWin = afterWs[i];
            break;
          }
        }
      }
      if (!newWin || newWin.isNull) throw new Error('ImageIntegration did not produce a master window.');
      var outPath = ${jsPath(params.outputPath)};
      var parentDir = File.extractDrive(outPath) + File.extractDirectory(outPath);
      if (parentDir && !File.directoryExists(parentDir)) File.createDirectory(parentDir, true);
      var saved = newWin.saveAs(outPath, false, false, false, false);
      ${pjsrSafeCloseWindowSnippet('newWin')}
      if (!saved) throw new Error('Failed to save calibration master to ' + outPath);
      return JSON.stringify({ outputPath: outPath, frameCount: files.length });
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);

  return { outputPath: params.outputPath, frameCount: params.inputFiles.length };
}

export async function runCalibrateFrames(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    outputDir: string;
    masterBiasPath?: string;
    masterDarkPath?: string;
    masterFlatPath?: string;
    optimizeDark?: boolean;
    pedestal?: number;
  }
): Promise<{ outputDir: string; outputFiles: string[] }> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  await mkdir(params.outputDir, { recursive: true });

  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new ImageCalibration;
      P.targetFrames = files.map(function(f) { return [true, f]; });
      P.masterBiasEnabled = ${params.masterBiasPath ? 'true' : 'false'};
      P.masterBiasPath = ${jsPath(params.masterBiasPath || '')};
      P.masterDarkEnabled = ${params.masterDarkPath ? 'true' : 'false'};
      P.masterDarkPath = ${jsPath(params.masterDarkPath || '')};
      P.masterFlatEnabled = ${params.masterFlatPath ? 'true' : 'false'};
      P.masterFlatPath = ${jsPath(params.masterFlatPath || '')};
      P.calibrateBias = false;
      P.calibrateDark = ${params.masterBiasPath && params.masterDarkPath ? 'true' : 'false'};
      P.calibrateFlat = false;
      P.optimizeDarks = ${params.optimizeDark ? 'true' : 'false'};
      P.outputDirectory = ${jsPath(params.outputDir)};
      P.outputExtension = '.xisf';
      P.outputPrefix = '';
      P.outputPostfix = '_c';
      P.outputSampleFormat = ImageCalibration.f32;
      P.outputPedestal = ${params.pedestal ?? 0};
      P.overwriteExistingFiles = true;
      P.noGUIMessages = true;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('ImageCalibration failed.');
      return 'OK';
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);
  const outputFiles = await collectAstroFiles(params.outputDir, false);

  return { outputDir: params.outputDir, outputFiles };
}

export async function runCosmeticCorrection(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    outputDir: string;
    useAutoDetect?: boolean;
    hotSigma?: number;
    coldSigma?: number;
    masterDarkPath?: string;
    cfa?: boolean;
  }
): Promise<{ outputDir: string; outputFiles: string[] }> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  await mkdir(params.outputDir, { recursive: true });

  const useAuto = params.useAutoDetect !== false;
  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new CosmeticCorrection;
      P.targetFrames = files.map(function(f) { return [true, f]; });
      P.outputDir = ${jsPath(params.outputDir)};
      P.outputExtension = '.xisf';
      P.prefix = '';
      P.postfix = '_cc';
      P.overwrite = true;
      P.cfa = ${params.cfa ? 'true' : 'false'};
      P.useMasterDark = ${params.masterDarkPath ? 'true' : 'false'};
      P.masterDarkPath = ${jsPath(params.masterDarkPath || '')};
      P.useAutoDetect = ${useAuto ? 'true' : 'false'};
      P.hotAutoCheck = ${useAuto ? 'true' : 'false'};
      P.hotAutoValue = ${params.hotSigma ?? DEFAULT_COSMETIC_SIGMA};
      P.coldAutoCheck = ${useAuto ? 'true' : 'false'};
      P.coldAutoValue = ${params.coldSigma ?? DEFAULT_COSMETIC_SIGMA};
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('CosmeticCorrection failed.');
      return 'OK';
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);
  const outputFiles = await collectAstroFiles(params.outputDir, false);

  return { outputDir: params.outputDir, outputFiles };
}

export async function runDebayerFrames(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    outputDir: string;
    bayerPattern?: 'Auto' | 'RGGB' | 'BGGR' | 'GBRG' | 'GRBG';
  }
): Promise<{ outputDir: string; outputFiles: string[] }> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  await mkdir(params.outputDir, { recursive: true });

  const patternConstMap: Record<string, string> = {
    Auto: 'Debayer.Auto',
    RGGB: 'Debayer.RGGB',
    BGGR: 'Debayer.BGGR',
    GBRG: 'Debayer.GBRG',
    GRBG: 'Debayer.GRBG',
  };
  const patternExpr = patternConstMap[params.bayerPattern || 'Auto'] || 'Debayer.Auto';

  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new Debayer;
      P.cfaPattern = ${patternExpr};
      P.debayerMethod = Debayer.VNG;
      P.showImages = false;
      P.noGUIMessages = true;
      P.evaluateNoise = false;
      P.targetItems = files.map(function(f) { return [true, f]; });
      P.outputDirectory = ${jsPath(params.outputDir)};
      P.outputExtension = '.xisf';
      P.outputPrefix = '';
      P.outputPostfix = '_d';
      P.overwriteExistingFiles = true;
      P.onError = Debayer.OnError_Continue;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('Debayer failed.');
      return 'OK';
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);
  const outputFiles = await collectAstroFiles(params.outputDir, false);

  return { outputDir: params.outputDir, outputFiles };
}

export async function runMeasureSubframes(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    pixelScaleArcsec?: number;
    approvalExpression?: string;
    approvedOutputDir?: string;
  }
): Promise<{
  measuredCount: number;
  approvedFiles: string[];
  rawOutput: string;
}> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  const resolvedApprovedDir =
    params.approvalExpression && params.approvedOutputDir ? params.approvedOutputDir : null;

  if (resolvedApprovedDir) {
    await mkdir(resolvedApprovedDir, { recursive: true });
  }

  const outputMode = resolvedApprovedDir !== null;
  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new SubframeSelector;
      P.routine = ${outputMode ? 'SubframeSelector.OutputSubframes' : 'SubframeSelector.MeasureSubframes'};
      P.nonInteractive = true;
      P.subframes = files.map(function(f) { return [true, f, '', '']; });
      P.subframeScale = ${params.pixelScaleArcsec ?? DEFAULT_PIXEL_SCALE_ARCSEC};
      P.approvalExpression = ${jsStr(params.approvalExpression || '')};
      ${
        resolvedApprovedDir
          ? `
            P.outputDirectory = ${jsPath(resolvedApprovedDir)};
            P.outputExtension = '.xisf';
            P.outputPostfix = '_a';
            P.overwriteExistingFiles = true;
          `
          : ''
      }
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('SubframeSelector execution failed.');
      var rows = [];
      if (P.measurements && P.measurements.length) {
        for (var i = 0; i < P.measurements.length; ++i) {
          var m = P.measurements[i];
          rows.push({
            file: m[3],
            approved: m[1],
            weight: m[4],
            fwhm: m[5],
            eccentricity: m[6],
            psfSignalWeight: m[7],
            snrWeight: m[9],
            median: m[10],
            noise: m[12],
            stars: m[14]
          });
        }
      }
      return JSON.stringify({ measuredCount: files.length, rows: rows });
    })();
  `;

  const { consoleOutput } = await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);
  const approvedFiles = resolvedApprovedDir
    ? await collectAstroFiles(resolvedApprovedDir, false)
    : params.inputFiles;

  return {
    measuredCount: params.inputFiles.length,
    approvedFiles,
    rawOutput: consoleOutput,
  };
}

export async function runLocalNormalize(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    referenceFile: string;
    outputDir: string;
    scale?: number;
  }
): Promise<{ outputDir: string; xnmlFiles: string[] }> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one registered frame.');
  }

  await mkdir(params.outputDir, { recursive: true });

  const code = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new LocalNormalization;
      P.referencePathOrViewId = ${jsPath(params.referenceFile)};
      P.referenceIsView = false;
      P.targetItems = files.map(function(f) { return [true, f]; });
      P.scale = ${params.scale ?? DEFAULT_LN_SCALE};
      P.noScale = false;
      P.generateNormalizedImages = LocalNormalization.GenerateNormalizedImages_Never;
      P.generateNormalizationData = true;
      P.outputDirectory = ${jsPath(params.outputDir)};
      P.overwriteExistingFiles = true;
      P.noGUIMessages = true;
      P.onError = LocalNormalization.OnError_Continue;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('LocalNormalization failed.');
      return 'OK';
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);
  const xnmlFiles = await collectFilesByExtension(params.outputDir, '.xnml');

  return { outputDir: params.outputDir, xnmlFiles };
}

export async function runAlignMasters(
  bridge: BridgeClient,
  params: {
    referenceFile: string;
    targetFiles: string[];
    outputDir: string;
    distortionCorrection?: boolean;
  }
): Promise<{
  referenceFile: string;
  outputDir: string;
  results: {
    outputImage: string;
    inliers: number;
    rmsError: number;
    shiftX: number;
    shiftY: number;
  }[];
}> {
  if (params.targetFiles.length === 0) {
    throw new Error('targetFiles must contain at least one master image path.');
  }

  await mkdir(params.outputDir, { recursive: true });

  const code = `
    (function() {
      var files = ${jsPathArray(params.targetFiles)};
      var P = new StarAlignment;
      P.referenceImage = ${jsPath(params.referenceFile)};
      P.referenceIsFile = true;
      P.targets = files.map(function(f) { return [true, true, f]; });
      P.outputDirectory = ${jsPath(params.outputDir)};
      P.outputExtension = '.xisf';
      P.outputPrefix = '';
      P.outputPostfix = '_r';
      P.overwriteExistingFiles = true;
      P.distortionCorrection = ${params.distortionCorrection !== false ? 'true' : 'false'};
      P.inheritAstrometricSolution = true;
      P.generateDrizzleData = false;
      P.onError = StarAlignment.Abort;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('StarAlignment master registration failed.');
      var out = [];
      if (P.outputData && P.outputData.length) {
        for (var i = 0; i < P.outputData.length; ++i) {
          var row = P.outputData[i];
          out.push({
            outputImage: row[0],
            inliers: row[3],
            rmsError: row[7],
            shiftX: row[13],
            shiftY: row[16]
          });
        }
      }
      return JSON.stringify(out);
    })();
  `;

  const { parsed } = await bridge.executePjsr<
    {
      outputImage: string;
      inliers: number;
      rmsError: number;
      shiftX: number;
      shiftY: number;
    }[]
  >(code, bridge.getConfig().batchTimeoutMs);

  return {
    referenceFile: params.referenceFile,
    outputDir: params.outputDir,
    results: Array.isArray(parsed) ? parsed : [],
  };
}

export async function runDrizzleIntegrate(
  bridge: BridgeClient,
  params: {
    drizzleFiles: string[];
    masterOutputPath: string;
    scale?: number;
    dropShrink?: number;
    kernel?: 'Square' | 'Circular' | 'Gaussian';
    enableCFA?: boolean;
    localNormalizationDir?: string;
  }
): Promise<{
  masterOutputPath: string;
  drizzleCount: number;
  usedLocalNormalization: boolean;
}> {
  if (params.drizzleFiles.length === 0) {
    throw new Error('drizzleFiles must contain at least one .xdrz file.');
  }

  if (!params.masterOutputPath) {
    throw new Error('masterOutputPath is required for runDrizzleIntegrate.');
  }

  const inputRows = params.drizzleFiles.map((drzPath) => {
    let lnPath = '';

    if (params.localNormalizationDir) {
      const candidate = join(
        params.localNormalizationDir,
        replaceExtension(basename(drzPath), '.xnml')
      );

      if (existsSync(candidate)) {
        lnPath = candidate;
      }
    } else {
      const sibling = replaceExtension(drzPath, '.xnml');

      if (existsSync(sibling)) {
        lnPath = sibling;
      }
    }

    return { drzPath, lnPath };
  });

  const usedLn = inputRows.some((r) => r.lnPath.length > 0);
  const kernelConst =
    params.kernel === 'Circular'
      ? 'DrizzleIntegration.Kernel_Circular'
      : params.kernel === 'Gaussian'
        ? 'DrizzleIntegration.Kernel_Gaussian'
        : 'DrizzleIntegration.Kernel_Square';

  const rowsLiteral = `[${inputRows
    .map((r) => `[true, ${jsPath(r.drzPath)}, ${jsPath(r.lnPath)}]`)
    .join(', ')}]`;

  const code = `
    (function() {
      var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
      var P = new DrizzleIntegration;
      P.inputData = ${rowsLiteral};
      P.scale = ${params.scale ?? DEFAULT_DRIZZLE_SCALE};
      P.dropShrink = ${params.dropShrink ?? DEFAULT_DRIZZLE_DROP_SHRINK};
      P.kernelFunction = ${kernelConst};
      P.enableCFA = ${params.enableCFA ? 'true' : 'false'};
      P.enableRejection = true;
      P.enableImageWeighting = true;
      P.enableSurfaceSplines = true;
      P.enableLocalDistortion = true;
      P.enableLocalNormalization = ${usedLn ? 'true' : 'false'};
      P.noGUIMessages = true;
      P.showImages = true;
      P.onError = DrizzleIntegration.Continue;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('DrizzleIntegration failed.');

      var masterWin = P.integrationImageId ? ImageWindow.windowById(P.integrationImageId) : null;
      if (!masterWin || masterWin.isNull) {
        var afterWs = ImageWindow.windows;
        for (var i = 0; i < afterWs.length; ++i) {
          if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
            masterWin = afterWs[i];
            break;
          }
        }
      }
      if (!masterWin || masterWin.isNull) {
        throw new Error('DrizzleIntegration did not produce a master window.');
      }
      var outPath = ${jsPath(params.masterOutputPath)};
      var parentDir = File.extractDrive(outPath) + File.extractDirectory(outPath);
      if (parentDir && !File.directoryExists(parentDir)) File.createDirectory(parentDir, true);
      var saved = masterWin.saveAs(outPath, false, false, false, false);
      var weightWin = P.weightImageId ? ImageWindow.windowById(P.weightImageId) : null;
      ${pjsrSafeCloseWindowSnippet('masterWin')}
      if (weightWin && !weightWin.isNull) {
        ${pjsrSafeCloseWindowSnippet('weightWin')}
      }
      if (!saved) throw new Error('Failed to save drizzled master to ' + outPath);
      return JSON.stringify({
        masterOutputPath: outPath,
        drizzleCount: ${params.drizzleFiles.length},
        usedLocalNormalization: ${usedLn ? 'true' : 'false'}
      });
    })();
  `;

  await bridge.executePjsr(code, bridge.getConfig().batchTimeoutMs);

  return {
    masterOutputPath: params.masterOutputPath,
    drizzleCount: params.drizzleFiles.length,
    usedLocalNormalization: usedLn,
  };
}

export interface StarDetectionOptions {
  noiseReductionFilterRadius?: number;
  sensitivity?: number;
  structureLayers?: number;
  ransacTolerance?: number;
}

export interface FailedRegistration {
  file: string;
  reason: string;
}

interface StarAlignmentRunResult {
  registered: string[];
  failed: FailedRegistration[];
}

const STAR_ALIGNMENT_LOG_NAME = 'StarAlignment.log';
const MAX_FAILURE_REASON_LINES = 4;

function buildStarDetectionAssignments(options: StarDetectionOptions): string {
  const assignments: string[] = [];

  if (options.noiseReductionFilterRadius !== undefined) {
    assignments.push(`P.noiseReductionFilterRadius = ${options.noiseReductionFilterRadius};`);
  }

  if (options.sensitivity !== undefined) {
    assignments.push(`P.sensitivity = ${options.sensitivity};`);
  }

  if (options.structureLayers !== undefined) {
    assignments.push(`P.structureLayers = ${options.structureLayers};`);
  }

  if (options.ransacTolerance !== undefined) {
    assignments.push(`P.ransacTolerance = ${options.ransacTolerance};`);
  }

  return assignments.join('\n      ');
}

export async function runAlignAndIntegrate(
  bridge: BridgeClient,
  params: {
    inputFiles: string[];
    alignedDir: string;
    masterOutputPath: string;
    referenceFile?: string;
    distortionCorrection?: boolean;
    rejection?: 'WinsorizedSigmaClip' | 'ESD' | 'LinearFit' | 'PercentileClip';
    sigmaLow?: number;
    sigmaHigh?: number;
    generateDrizzleData?: boolean;
    useLocalNormalization?: boolean;
    localNormalizationScale?: number;
  } & StarDetectionOptions
): Promise<{
  referenceFile: string;
  alignedFiles: string[];
  failedFrames: FailedRegistration[];
  starAlignmentLogPath: string;
  drizzleFiles: string[];
  xnmlFiles: string[];
  masterOutputPath: string;
}> {
  if (params.inputFiles.length === 0) {
    throw new Error('inputFiles must contain at least one frame.');
  }

  if (!params.masterOutputPath) {
    throw new Error('masterOutputPath is required for runAlignAndIntegrate.');
  }

  await mkdir(params.alignedDir, { recursive: true });
  const refFile = params.referenceFile || params.inputFiles[0];
  const logPath = join(params.alignedDir, STAR_ALIGNMENT_LOG_NAME);

  // The console log is the only place StarAlignment explains a failed target
  // (too few stars, RANSAC failure), so capture it and attach the reason per frame.
  const alignCode = `
    (function() {
      var files = ${jsPathArray(params.inputFiles)};
      var P = new StarAlignment;
      P.referenceImage = ${jsPath(refFile)};
      P.referenceIsFile = true;
      P.targets = files.map(function(f) { return [true, true, f]; });
      P.outputDirectory = ${jsPath(params.alignedDir)};
      P.outputExtension = '.xisf';
      P.outputPrefix = '';
      P.outputPostfix = '_r';
      P.overwriteExistingFiles = true;
      P.distortionCorrection = ${params.distortionCorrection ? 'true' : 'false'};
      P.inheritAstrometricSolution = true;
      P.generateDrizzleData = ${params.generateDrizzleData ? 'true' : 'false'};
      ${buildStarDetectionAssignments(params)}
      P.onError = StarAlignment.Continue;
      P.noGUIMessages = true;

      console.beginLog();
      var ok = P.executeGlobal();
      var log = String(console.endLog().toString());

      var logFile = new File;
      logFile.createForWriting(${jsPath(logPath)});
      logFile.outText(log);
      logFile.close();

      if (ok === false) throw new Error('StarAlignment failed.');

      function failureReason(file) {
        var name = File.extractName(file);
        var start = log.lastIndexOf(name);
        if (start < 0) return 'No StarAlignment log entry found for this target.';
        var next = log.indexOf('* Loading target file', start + name.length);
        var section = log.substring(start, next < 0 ? log.length : next);
        var lines = section.split('\\n');
        var picked = [];
        for (var j = 0; j < lines.length; ++j) {
          var line = lines[j].replace(/^\\[[^\\]]*\\]\\s*/, '').trim();
          if (line.indexOf('**') === 0 && picked.indexOf(line) < 0) picked.push(line);
        }
        if (picked.length === 0) return 'StarAlignment did not register this target.';
        return picked.slice(-${MAX_FAILURE_REASON_LINES}).join(' | ');
      }

      var registered = [];
      var failed = [];
      for (var i = 0; i < files.length; ++i) {
        var row = P.outputData[i];
        var outPath = row ? String(row[0] || '') : '';
        if (outPath.length > 0 && File.exists(outPath)) {
          registered.push(outPath);
        } else {
          failed.push({ file: files[i], reason: failureReason(files[i]) });
        }
      }
      return JSON.stringify({ registered: registered, failed: failed });
    })();
  `;
  const alignRes = await bridge.executePjsr<StarAlignmentRunResult>(
    alignCode,
    bridge.getConfig().batchTimeoutMs
  );

  if (!alignRes.parsed) {
    throw new Error(`StarAlignment returned no result. See ${logPath}.`);
  }

  // Use only this run's outputs, so stale frames left in alignedDir are never stacked.
  const alignedFiles = alignRes.parsed.registered;
  const failedFrames = alignRes.parsed.failed;

  if (alignedFiles.length === 0) {
    const reasons = failedFrames.map((f) => `${basename(f.file)}: ${f.reason}`).join('\n');

    throw new Error(`StarAlignment registered 0 frames. See ${logPath}.\n${reasons}`);
  }

  const refStem = basename(refFile, extname(refFile));
  const lnReference = alignedFiles.find((f) => basename(f).startsWith(refStem)) ?? alignedFiles[0];
  let xnmlFiles: string[] = [];

  if (params.useLocalNormalization && alignedFiles.length >= MIN_FRAMES_FOR_LIGHT_REJECTION) {
    const lnRes = await runLocalNormalize(bridge, {
      inputFiles: alignedFiles,
      referenceFile: lnReference,
      outputDir: params.alignedDir,
      scale: params.localNormalizationScale,
    });
    xnmlFiles = lnRes.xnmlFiles;
  }

  const drizzleFiles = params.generateDrizzleData
    ? alignedFiles
        .map((framePath) => replaceExtension(framePath, '.xdrz'))
        .filter((drzPath) => existsSync(drzPath))
    : [];

  const integrationRows = alignedFiles.map((framePath) => {
    const drzCandidate = replaceExtension(framePath, '.xdrz');
    const xnmlCandidate = replaceExtension(framePath, '.xnml');
    const drzPath = params.generateDrizzleData && existsSync(drzCandidate) ? drzCandidate : '';
    const lnPath = xnmlFiles.length > 0 && existsSync(xnmlCandidate) ? xnmlCandidate : '';

    return { framePath, drzPath, lnPath };
  });

  const hasDrizzle = integrationRows.some((r) => r.drzPath.length > 0);
  const hasLn = integrationRows.some((r) => r.lnPath.length > 0);
  const imagesLiteral = `[${integrationRows
    .map((r) => `[true, ${jsPath(r.framePath)}, ${jsPath(r.drzPath)}, ${jsPath(r.lnPath)}]`)
    .join(', ')}]`;

  const rejMap: Record<string, string> = {
    WinsorizedSigmaClip: 'ImageIntegration.WinsorizedSigmaClip',
    ESD: 'ImageIntegration.Rejection_ESD',
    LinearFit: 'ImageIntegration.LinearFit',
    PercentileClip: 'ImageIntegration.PercentileClip',
  };
  const rejExpr =
    alignedFiles.length < MIN_FRAMES_FOR_LIGHT_REJECTION
      ? 'ImageIntegration.NoRejection'
      : rejMap[params.rejection || 'WinsorizedSigmaClip'] || 'ImageIntegration.WinsorizedSigmaClip';

  const normExpr = hasLn
    ? 'ImageIntegration.LocalNormalization'
    : 'ImageIntegration.AdditiveWithScaling';
  const rejNormExpr = hasLn
    ? 'ImageIntegration.LocalRejectionNormalization'
    : 'ImageIntegration.Scale';

  const integrateCode = `
    (function() {
      var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
      var P = new ImageIntegration;
      P.images = ${imagesLiteral};
      P.combination = ImageIntegration.Average;
      P.weightMode = ImageIntegration.NoiseEvaluation;
      P.normalization = ${normExpr};
      P.rejection = ${rejExpr};
      P.rejectionNormalization = ${rejNormExpr};
      P.sigmaLow = ${params.sigmaLow ?? DEFAULT_SIGMA_LOW};
      P.sigmaHigh = ${params.sigmaHigh ?? DEFAULT_SIGMA_HIGH};
      P.generateRejectionMaps = false;
      P.generateDrizzleData = ${hasDrizzle ? 'true' : 'false'};
      P.evaluateSNR = true;
      P.noGUIMessages = true;
      var ok = P.executeGlobal();
      if (ok === false) throw new Error('ImageIntegration failed.');

      var newWin = P.integrationImageId ? ImageWindow.windowById(P.integrationImageId) : null;
      if (!newWin || newWin.isNull) {
        var afterWs = ImageWindow.windows;
        for (var i = 0; i < afterWs.length; ++i) {
          if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
            newWin = afterWs[i];
            break;
          }
        }
      }
      if (!newWin || newWin.isNull) throw new Error('ImageIntegration did not produce a stacked master window.');
      var outPath = ${jsPath(params.masterOutputPath)};
      var parentDir = File.extractDrive(outPath) + File.extractDirectory(outPath);
      if (parentDir && !File.directoryExists(parentDir)) File.createDirectory(parentDir, true);
      var saved = newWin.saveAs(outPath, false, false, false, false);
      ${pjsrSafeCloseWindowSnippet('newWin')}
      if (!saved) throw new Error('Failed to save integrated master to ' + outPath);
      return JSON.stringify({ masterOutputPath: outPath, stackedCount: ${alignedFiles.length} });
    })();
  `;
  await bridge.executePjsr(integrateCode, bridge.getConfig().batchTimeoutMs);

  return {
    referenceFile: refFile,
    alignedFiles,
    failedFrames,
    starAlignmentLogPath: logPath,
    drizzleFiles,
    xnmlFiles,
    masterOutputPath: params.masterOutputPath,
  };
}

export function registerPreprocessingTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'scan_raw_dataset',
    'Scan a raw astrophotography folder (FITS/XISF/RAW) without opening images in PixInsight. Groups frames into lights, darks (by exposure), flats, and bias (including superbias) by filter and flags missing calibration sets.',
    {
      rootDir: z.string().describe('Absolute path to the dataset root folder'),
      recursive: z.boolean().default(true).describe('Search subdirectories recursively'),
      includeFilePaths: z
        .boolean()
        .default(false)
        .describe('Include full grouped file path arrays in addition to frame counts'),
    },
    async ({ rootDir, recursive, includeFilePaths }) => {
      try {
        const summary = await scanRawDataset(rootDir, recursive);
        const compact: Record<string, unknown> = {
          rootDir: summary.rootDir,
          totalFiles: summary.totalFiles,
          countsByType: summary.countsByType,
          lightsByFilter: Object.fromEntries(
            Object.entries(summary.lightsByFilter).map(([k, v]) => [k, v.length])
          ),
          flatsByFilter: Object.fromEntries(
            Object.entries(summary.flatsByFilter).map(([k, v]) => [k, v.length])
          ),
          darkCount: summary.darks.length,
          darksByExposureSec: Object.fromEntries(
            Object.entries(summary.darksByExposureSec).map(([k, v]) => [k, v.length])
          ),
          lightExposuresSec: summary.lightExposuresSec,
          biasCount: summary.biases.length,
          detectedBayerPatterns: summary.detectedBayerPatterns,
          detectedObjects: summary.detectedObjects,
          warnings: summary.warnings,
        };

        if (includeFilePaths) {
          compact.lightFilesByFilter = summary.lightsByFilter;
          compact.flatFilesByFilter = summary.flatsByFilter;
          compact.darkFilesByExposureSec = summary.darksByExposureSec;
          compact.biasFiles = summary.biases;
        }

        return okText(JSON.stringify(compact, null, 2));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'integrate_calibration_master',
    'Integrate raw bias, dark, or flat frames into a master calibration XISF using ImageIntegration.',
    {
      inputDir: z
        .string()
        .optional()
        .describe('Directory containing raw calibration frames (alternative to inputFiles)'),
      inputFiles: z
        .array(z.string())
        .optional()
        .describe('Explicit list of raw calibration file paths'),
      masterType: z
        .enum(['bias', 'dark', 'flat'])
        .describe('Calibration master type (controls normalization)'),
      outputPath: z
        .string()
        .describe('Absolute output .xisf path for the master calibration frame'),
      sigmaLow: z.number().default(DEFAULT_SIGMA_LOW).describe('Low sigma rejection'),
      sigmaHigh: z.number().default(DEFAULT_SIGMA_HIGH).describe('High sigma rejection'),
    },
    async ({ inputDir, inputFiles, masterType, outputPath, sigmaLow, sigmaHigh }) => {
      try {
        const files =
          inputFiles && inputFiles.length > 0
            ? inputFiles
            : inputDir
              ? await collectAstroFiles(inputDir, false)
              : [];
        const res = await runIntegrateCalibrationMaster(bridge, {
          inputFiles: files,
          outputPath,
          masterType,
          sigmaLow,
          sigmaHigh,
        });

        return okText(`Integrated ${res.frameCount} ${masterType} frame(s) -> ${res.outputPath}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'calibrate_frames',
    'Calibrate light (or flat) frames using PixInsight ImageCalibration with optional master bias, dark, and flat.',
    {
      inputDir: z.string().optional().describe('Folder containing frames to calibrate'),
      inputFiles: z.array(z.string()).optional().describe('Explicit list of input file paths'),
      outputDir: z.string().describe('Output folder for calibrated .xisf frames'),
      masterBiasPath: z.string().optional().describe('Path to master bias'),
      masterDarkPath: z.string().optional().describe('Path to master dark'),
      masterFlatPath: z.string().optional().describe('Path to master flat'),
      optimizeDark: z
        .boolean()
        .default(false)
        .describe('Enable dark scaling optimization (leave false for most modern CMOS sensors)'),
      pedestal: z
        .number()
        .int()
        .min(0)
        .max(MAX_OUTPUT_PEDESTAL)
        .default(0)
        .describe('Output pedestal in DN (e.g., 100-500 for faint narrowband)'),
    },
    async (params) => {
      try {
        const files =
          params.inputFiles && params.inputFiles.length > 0
            ? params.inputFiles
            : params.inputDir
              ? await collectAstroFiles(params.inputDir, false)
              : [];
        const res = await runCalibrateFrames(bridge, {
          ...params,
          inputFiles: files,
        });

        return okText(
          `Calibrated ${files.length} frame(s) -> ${res.outputFiles.length} file(s) in ${res.outputDir}`
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'cosmetic_correction',
    'Remove residual hot and cold pixels from calibrated frames using PixInsight CosmeticCorrection.',
    {
      inputDir: z.string().optional().describe('Folder containing calibrated frames'),
      inputFiles: z.array(z.string()).optional().describe('Explicit list of frame paths'),
      outputDir: z.string().describe('Output folder for cosmetically corrected frames'),
      hotSigma: z.number().default(DEFAULT_COSMETIC_SIGMA).describe('Auto-detect hot pixel sigma'),
      coldSigma: z
        .number()
        .default(DEFAULT_COSMETIC_SIGMA)
        .describe('Auto-detect cold pixel sigma'),
      masterDarkPath: z.string().optional().describe('Optional master dark for defect detection'),
      cfa: z.boolean().default(false).describe('Set true for undebayered OSC CFA frames'),
    },
    async (params) => {
      try {
        const files =
          params.inputFiles && params.inputFiles.length > 0
            ? params.inputFiles
            : params.inputDir
              ? await collectAstroFiles(params.inputDir, false)
              : [];
        const res = await runCosmeticCorrection(bridge, {
          ...params,
          inputFiles: files,
        });

        return okText(
          `CosmeticCorrection completed: ${res.outputFiles.length} file(s) in ${res.outputDir}`
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'debayer_frames',
    'Debayer calibrated OSC CFA frames into RGB XISF files using PixInsight Debayer (VNG).',
    {
      inputDir: z.string().optional().describe('Folder containing calibrated CFA frames'),
      inputFiles: z.array(z.string()).optional().describe('Explicit list of CFA frame paths'),
      outputDir: z.string().describe('Output folder for debayered RGB frames'),
      bayerPattern: z
        .enum(['Auto', 'RGGB', 'BGGR', 'GBRG', 'GRBG'])
        .default('Auto')
        .describe('CFA Bayer matrix pattern'),
    },
    async (params) => {
      try {
        const files =
          params.inputFiles && params.inputFiles.length > 0
            ? params.inputFiles
            : params.inputDir
              ? await collectAstroFiles(params.inputDir, false)
              : [];
        const res = await runDebayerFrames(bridge, {
          inputFiles: files,
          outputDir: params.outputDir,
          bayerPattern: params.bayerPattern,
        });

        return okText(
          `Debayered ${files.length} frame(s) (${params.bayerPattern}) -> ${res.outputFiles.length} RGB file(s) in ${res.outputDir}`
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'measure_subframes',
    'Measure subframe quality (FWHM, eccentricity, median, noise, star count) using SubframeSelector and optionally output approved frames matching an approval expression.',
    {
      inputDir: z.string().optional().describe('Folder containing subframes'),
      inputFiles: z.array(z.string()).optional().describe('Explicit list of subframe paths'),
      pixelScaleArcsec: z
        .number()
        .positive()
        .default(DEFAULT_PIXEL_SCALE_ARCSEC)
        .describe('Image scale in arcsec/pixel (used for FWHM reporting)'),
      approvalExpression: z
        .string()
        .optional()
        .describe(
          "Optional SubframeSelector approval expression (e.g. 'FWHM <= 4.5 && Eccentricity <= 0.6')"
        ),
      approvedOutputDir: z
        .string()
        .optional()
        .describe('If set with approvalExpression, writes approved frames to this folder'),
    },
    async ({ inputDir, inputFiles, pixelScaleArcsec, approvalExpression, approvedOutputDir }) => {
      try {
        const files =
          inputFiles && inputFiles.length > 0
            ? inputFiles
            : inputDir
              ? await collectAstroFiles(inputDir, false)
              : [];

        if (files.length === 0) {
          return errText('No subframes found to measure.');
        }

        const res = await runMeasureSubframes(bridge, {
          inputFiles: files,
          pixelScaleArcsec,
          approvalExpression,
          approvedOutputDir,
        });

        return okText(res.rawOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'local_normalize',
    'Run PixInsight LocalNormalization on registered subframes to generate .xnml normalization files (flattens drifting sky gradients before ImageIntegration and DrizzleIntegration).',
    {
      inputDir: z.string().optional().describe('Folder containing registered (_r) frames'),
      inputFiles: z
        .array(z.string())
        .optional()
        .describe('Explicit list of registered frame paths'),
      referenceFile: z
        .string()
        .describe('Absolute path to the cleanest registered reference frame'),
      outputDir: z
        .string()
        .describe('Output folder for .xnml files (usually the same aligned folder)'),
      scale: z
        .number()
        .int()
        .min(MIN_LN_SCALE)
        .max(MAX_LN_SCALE)
        .default(DEFAULT_LN_SCALE)
        .describe('LocalNormalization scale in pixels (default 1024)'),
    },
    async ({ inputDir, inputFiles, referenceFile, outputDir, scale }) => {
      try {
        const files =
          inputFiles && inputFiles.length > 0
            ? inputFiles
            : inputDir
              ? await collectAstroFiles(inputDir, false)
              : [];
        const res = await runLocalNormalize(bridge, {
          inputFiles: files,
          referenceFile,
          outputDir,
          scale,
        });

        return okText(
          `LocalNormalization generated ${res.xnmlFiles.length} .xnml file(s) in ${res.outputDir}`
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'align_and_integrate',
    'Register subframes with StarAlignment, optionally run LocalNormalization, and stack into a master XISF using ImageIntegration (also updates .xdrz drizzle files when generateDrizzleData=true).',
    {
      inputDir: z.string().optional().describe('Folder containing calibrated/debayered subframes'),
      inputFiles: z.array(z.string()).optional().describe('Explicit list of subframe paths'),
      alignedDir: z.string().describe('Output folder for registered (_r) frames'),
      masterOutputPath: z.string().describe('Absolute output .xisf path for the stacked master'),
      referenceFile: z
        .string()
        .optional()
        .describe('Reference frame for StarAlignment (defaults to first input file)'),
      distortionCorrection: z
        .boolean()
        .default(false)
        .describe('Enable surface-spline distortion correction in StarAlignment'),
      rejection: z
        .enum(['WinsorizedSigmaClip', 'ESD', 'LinearFit', 'PercentileClip'])
        .default('WinsorizedSigmaClip')
        .describe('Pixel rejection algorithm (ESD recommended for 20+ frames)'),
      sigmaLow: z.number().default(DEFAULT_SIGMA_LOW).describe('Low sigma rejection threshold'),
      sigmaHigh: z.number().default(DEFAULT_SIGMA_HIGH).describe('High sigma rejection threshold'),
      generateDrizzleData: z
        .boolean()
        .default(false)
        .describe('Generate and update .xdrz drizzle files for subsequent drizzle_integrate'),
      useLocalNormalization: z
        .boolean()
        .default(false)
        .describe('Run LocalNormalization on registered frames before integration'),
      localNormalizationScale: z
        .number()
        .int()
        .min(MIN_LN_SCALE)
        .max(MAX_LN_SCALE)
        .default(DEFAULT_LN_SCALE)
        .describe('Scale for LocalNormalization when enabled'),
      noiseReductionFilterRadius: z
        .number()
        .int()
        .min(0)
        .max(MAX_STAR_NOISE_REDUCTION_RADIUS)
        .optional()
        .describe(
          'StarAlignment star detection noise reduction radius (PixInsight default 0). Use 2-3 for noisy DSLR/OSC frames that fail with few star pair matches.'
        ),
      sensitivity: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('StarAlignment star detection sensitivity (PixInsight default 0.5)'),
      structureLayers: z
        .number()
        .int()
        .min(1)
        .max(MAX_STAR_STRUCTURE_LAYERS)
        .optional()
        .describe('StarAlignment star detection structure layers (PixInsight default 5)'),
      ransacTolerance: z
        .number()
        .min(MIN_RANSAC_TOLERANCE)
        .max(MAX_RANSAC_TOLERANCE)
        .optional()
        .describe('StarAlignment RANSAC tolerance in pixels (PixInsight default 1.9)'),
    },
    async (params) => {
      try {
        const files =
          params.inputFiles && params.inputFiles.length > 0
            ? params.inputFiles
            : params.inputDir
              ? await collectAstroFiles(params.inputDir, false)
              : [];
        const res = await runAlignAndIntegrate(bridge, {
          ...params,
          inputFiles: files,
        });
        const failedLines = res.failedFrames.map((f) => `  - ${basename(f.file)}: ${f.reason}`);
        const failedSection =
          failedLines.length > 0
            ? `\n${failedLines.length} frame(s) failed to register (log: ${res.starAlignmentLogPath}):\n${failedLines.join('\n')}`
            : '';

        return okText(
          `Aligned ${res.alignedFiles.length} of ${files.length} frame(s) against ${basename(res.referenceFile)} ` +
            `(LN=${res.xnmlFiles.length}, drizzle=${res.drizzleFiles.length}) -> ${res.masterOutputPath}` +
            failedSection
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'drizzle_integrate',
    'Integrate updated .xdrz drizzle files (and matching .xnml LocalNormalization files if present) using PixInsight DrizzleIntegration (supports 1x, 2x, and CFA drizzle).',
    {
      drizzleDir: z
        .string()
        .optional()
        .describe(
          'Folder containing .xdrz files produced by align_and_integrate(generateDrizzleData=true)'
        ),
      drizzleFiles: z.array(z.string()).optional().describe('Explicit list of .xdrz file paths'),
      masterOutputPath: z.string().describe('Absolute output .xisf path for the drizzled master'),
      scale: z
        .number()
        .min(MIN_DRIZZLE_SCALE)
        .max(MAX_DRIZZLE_SCALE)
        .default(DEFAULT_DRIZZLE_SCALE)
        .describe('Drizzle scale factor (1.0 or 2.0)'),
      dropShrink: z
        .number()
        .min(MIN_DRIZZLE_DROP_SHRINK)
        .max(1.0)
        .default(DEFAULT_DRIZZLE_DROP_SHRINK)
        .describe('Drop shrink factor (0.90 recommended for narrowband)'),
      kernel: z
        .enum(['Square', 'Circular', 'Gaussian'])
        .default('Square')
        .describe('Drizzle kernel shape'),
      enableCFA: z.boolean().default(false).describe('Enable CFA Drizzle for undebayered OSC data'),
      localNormalizationDir: z
        .string()
        .optional()
        .describe('Optional folder containing .xnml files (defaults to same directory as .xdrz)'),
    },
    async ({
      drizzleDir,
      drizzleFiles,
      masterOutputPath,
      scale,
      dropShrink,
      kernel,
      enableCFA,
      localNormalizationDir,
    }) => {
      try {
        const files =
          drizzleFiles && drizzleFiles.length > 0
            ? drizzleFiles
            : drizzleDir
              ? await collectFilesByExtension(drizzleDir, '.xdrz')
              : [];
        const res = await runDrizzleIntegrate(bridge, {
          drizzleFiles: files,
          masterOutputPath,
          scale,
          dropShrink,
          kernel,
          enableCFA,
          localNormalizationDir,
        });

        return okText(
          `DrizzleIntegration (${scale}x, dropShrink=${dropShrink}, LN=${res.usedLocalNormalization}) ` +
            `stacked ${res.drizzleCount} file(s) -> ${res.masterOutputPath}`
        );
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'align_masters',
    'Register pre-integrated master files (e.g., OIII and SII masters) onto a reference master (e.g., Ha) using StarAlignment with surface-spline distortion correction and report exact shift/RMS error.',
    {
      referenceFile: z.string().describe('Absolute path to the reference master (.xisf/.fits)'),
      targetFiles: z
        .array(z.string())
        .min(1)
        .describe('One or more target master file paths to align to referenceFile'),
      outputDir: z.string().describe('Output directory for registered (*_r.xisf) masters'),
      distortionCorrection: z
        .boolean()
        .default(true)
        .describe('Enable 2D surface-spline distortion correction (default true)'),
    },
    async ({ referenceFile, targetFiles, outputDir, distortionCorrection }) => {
      try {
        const res = await runAlignMasters(bridge, {
          referenceFile,
          targetFiles,
          outputDir,
          distortionCorrection,
        });

        return okText(JSON.stringify(res, null, 2));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
