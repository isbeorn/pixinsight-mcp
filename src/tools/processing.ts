import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import {
  checkMarsCoverage,
  readPixInsightDatabaseSettings,
} from '../bridge/pixinsight-settings.js';
import { toPjsrPath } from '../bridge/platform.js';
import { sendProtocolLog } from '../bridge/protocol-logging.js';
import {
  jsStr,
  pjsrAutoStfSnippet,
  pjsrCopyAstrometry,
  pjsrCreateWindowFromImage,
  pjsrRequireProcess,
  pjsrRequireView,
  pjsrUndoNoSwapExpr,
} from '../pjsr-helpers/builders.js';
import { type SpectrumKind, resolveSpectrum } from '../pjsr-helpers/spectrum-database.js';
import { errText, getErrorMessage, okText } from './common.js';

const LONG_PROCESS_TIMEOUT_MS = 900_000;
const DETAIL_PROCESS_TIMEOUT_MS = 600_000;
const SOLVE_TIMEOUT_MS = 300_000;

const DEFAULT_GC_SCALE = 5;
const DEFAULT_GC_SMOOTHNESS = 0.4;
const DEFAULT_MGC_SCALE = 384;
const DEFAULT_MGC_STRUCTURE_SEPARATION = 3;
const DEFAULT_MGC_SMOOTHNESS = 1.0;
const DEFAULT_ABE_DEGREE = 2;
const MAX_ABE_DEGREE = 6;
const ABE_CORRECTION_SUBTRACT = 1;
const ABE_CORRECTION_DIVIDE = 2;
const DEFAULT_DBE_SMOOTHING = 0.85;
const MIN_DBE_SMOOTHING = 0.05;
const MAX_DBE_SMOOTHING = 1.0;
const DEFAULT_DBE_RADIUS = 60;
const MIN_DBE_RADIUS = 10;
const MAX_DBE_RADIUS = 150;
const DEFAULT_DBE_EXCLUDE_RX = 0.27;
const DEFAULT_DBE_EXCLUDE_RY = 0.34;
const DEFAULT_DBE_AXIAL_COUNT = 6;
const DBE_SAMPLE_GRID_X = [0.006, 0.14, 0.3, 0.5, 0.7, 0.86, 0.994];
const DBE_SAMPLE_GRID_Y = [0.008, 0.22, 0.5, 0.78, 0.992];
const HARVARD_VIZIER_SERVER = 'https://vizier.cfa.harvard.edu/';

const DEFAULT_BXT_SHARPEN_STARS = 0.25;
const DEFAULT_BXT_SHARPEN_NONSTELLAR = 0.5;
const DEFAULT_BXT_PSF_DIAMETER = 2.5;
const MAX_BXT_PSF_DIAMETER = 8;
const MIN_HALO_ADJUST = -0.5;
const MAX_HALO_ADJUST = 0.5;

const DEFAULT_NXT_DENOISE = 0.6;
const DEFAULT_NXT_DETAIL = 0.15;
const DEFAULT_NXT_FREQ_SCALE = 5.0;
const MAX_NXT_FREQ_SCALE = 20.0;
const MAX_NXT_ITERATIONS = 5;

const MIN_INT_RESAMPLE_FACTOR = 2;
const MAX_INT_RESAMPLE_FACTOR = 8;
const MIN_RESAMPLE_SCALE = 0.1;
const MAX_RESAMPLE_SCALE = 4.0;
const DEFAULT_LINEAR_FIT_REJECT_HIGH = 0.92;
const MIN_LINEAR_FIT_REJECT_HIGH = 0.5;
const MAX_LINEAR_FIT_REJECT_LOW = 0.5;
const MAX_COLOR_SAT_BOOST = 5.0;
const MIN_HUE_SHIFT = -0.5;
const MAX_HUE_SHIFT = 0.5;
const DEFAULT_SYNTH_HA_WEIGHT = 0.6;
const DEFAULT_SYNTH_O_WEIGHT = 0.3;
const DEFAULT_SYNTH_S_WEIGHT = 0.1;

const DEFAULT_STF_SHADOWS_CLIP = -2.8;
const DEFAULT_STF_TARGET_BG = 0.22;
const MIN_STF_TARGET_BG = 0.05;
const MAX_STF_TARGET_BG = 0.5;
const DEFAULT_GHS_D = 2.0;
const MAX_GHS_D = 10;
const DEFAULT_GHS_B = 2.0;
const MIN_GHS_B = -5;
const MAX_GHS_B = 15;
const DEFAULT_GHS_SP = 0.002;
const DEFAULT_HT_MIDTONES = 0.25;
const MIN_HT_MIDTONES = 0.001;
const MAX_HT_MIDTONES = 0.999;
const DEFAULT_ARCSINH_FACTOR = 20.0;
const MAX_ARCSINH_FACTOR = 1000;

const DEFAULT_SCNR_AMOUNT = 0.8;
const DEFAULT_HA_STRENGTH = 0.35;
const MAX_HA_STRENGTH = 2;
const HA_BLUE_RATIO = 0.2;
const DEFAULT_LRGB_WEIGHT = 0.5;
const MIN_LRGB_WEIGHT = 0.1;

const MIN_LHE_RADIUS = 16;
const MAX_LHE_RADIUS = 512;
const DEFAULT_LHE_RADIUS = 64;
const MAX_LHE_CONTRAST = 8.0;
const DEFAULT_LHE_CONTRAST = 2.0;
const MIN_LHE_AMOUNT = 0.05;
const DEFAULT_LHE_AMOUNT = 0.35;
const MIN_HDRMT_LAYERS = 2;
const MAX_HDRMT_LAYERS = 10;
const DEFAULT_HDRMT_LAYERS = 6;
const MAX_HDRMT_ITERATIONS = 4;
const MIN_CURVE_POINTS = 2;

function buildDefaultDbeSamples(
  excludeCenter: boolean,
  cx: number,
  cy: number,
  rx: number,
  ry: number
): [number, number][] {
  const pts: [number, number][] = [];

  for (const y of DBE_SAMPLE_GRID_Y) {
    for (const x of DBE_SAMPLE_GRID_X) {
      if (excludeCenter && rx > 0 && ry > 0) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;

        if (dx * dx + dy * dy <= 1.0) {
          continue;
        }
      }

      pts.push([x, y]);
    }
  }

  return pts;
}

export async function execGradientRemoval(
  bridge: BridgeClient,
  params: {
    viewId: string;
    method: 'gc' | 'mgc' | 'abe' | 'dbe';
    scale?: number;
    smoothness?: number;
    polyDegree?: number;
    tolerance?: number;
    correction?: 'subtract' | 'divide';
    discardModel?: boolean;
    useMars?: boolean;
    marsDatabaseFiles?: string[];
    marsGrayFilter?: string;
    marsRedFilter?: string;
    marsGreenFilter?: string;
    marsBlueFilter?: string;
    mgcStructureSeparation?: number;
    mgcEdgeCorrection?: boolean;
    dbeSamples?: [number, number][];
    dbeSmoothing?: number;
    dbeSampleRadius?: number;
    dbeExcludeCenter?: boolean;
    dbeExcludeCenterX?: number;
    dbeExcludeCenterY?: number;
    dbeExcludeRadiusX?: number;
    dbeExcludeRadiusY?: number;
  }
): Promise<string> {
  const { viewId, method } = params;
  let opCode: string;

  if (method === 'gc') {
    opCode = `
      ${pjsrRequireProcess('GradientCorrection')}
      var P = new GradientCorrection;
      P.scale = ${params.scale ?? DEFAULT_GC_SCALE};
      P.smoothness = ${params.smoothness ?? DEFAULT_GC_SMOOTHNESS};
      P.automaticConvergence = true;
      P.generateGradientModel = ${params.discardModel === false ? 'true' : 'false'};
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('GradientCorrection returned false.');
    `;
  } else if (method === 'mgc') {
    let marsFiles = params.marsDatabaseFiles ?? [];

    if (params.useMars !== false && marsFiles.length === 0) {
      const dbSettings = await readPixInsightDatabaseSettings();
      marsFiles = dbSettings.marsDatabases.filter((db) => db.exists).map((db) => db.path);
    }

    const useMarsDb = params.useMars !== false && marsFiles.length > 0;
    const marsEntriesLiteral = `[${marsFiles.map((f) => `[true, ${jsStr(toPjsrPath(f))}]`).join(', ')}]`;
    const grayFilter = params.marsGrayFilter ?? 'L';
    const redFilter = params.marsRedFilter ?? 'R';
    const greenFilter = params.marsGreenFilter ?? 'G';
    const blueFilter = params.marsBlueFilter ?? 'B';

    opCode = `
      ${pjsrRequireProcess('MultiscaleGradientCorrection')}
      var P = new MultiscaleGradientCorrection;
      P.useMARSDatabase = ${useMarsDb ? 'true' : 'false'};
      ${useMarsDb ? `P.marsDatabaseFiles = ${marsEntriesLiteral};` : ''}
      P.grayMARSFilter = ${jsStr(grayFilter)};
      P.redMARSFilter = ${jsStr(redFilter)};
      P.greenMARSFilter = ${jsStr(greenFilter)};
      P.blueMARSFilter = ${jsStr(blueFilter)};
      P.gradientScale = ${params.scale ?? DEFAULT_MGC_SCALE};
      P.structureSeparation = ${params.mgcStructureSeparation ?? DEFAULT_MGC_STRUCTURE_SEPARATION};
      P.modelSmoothness = ${params.smoothness ?? DEFAULT_MGC_SMOOTHNESS};
      P.edgeCorrection = ${params.mgcEdgeCorrection !== false ? 'true' : 'false'};
      P.allowMARSMosaics = true;
      P.autoScaleFactors = true;
      P.showGradientModel = ${params.discardModel === false ? 'true' : 'false'};
      var ok = P.executeOn(v);
      if (ok === false || P.isValid === false) {
        throw new Error(
          'MultiscaleGradientCorrection failed (isValid=' + P.isValid + '). ' +
          'Ensure the view is plate-solved, run flux_calibrate (SPFC) first, and verify MARS covers the target coordinates and filters.'
        );
      }
      return JSON.stringify({
        viewId: v.id,
        method: 'mgc',
        useMarsDatabase: P.useMARSDatabase,
        marsDatabaseFiles: ${JSON.stringify(marsFiles)},
        gradientScale: P.gradientScale,
        edgeCorrection: P.edgeCorrection,
        targetResolutionArcsec: P.targetResolution,
        referenceResolutionArcsec: P.referenceResolution,
        scaleFactors: { rk: P.scaleFactorRK, g: P.scaleFactorG, b: P.scaleFactorB }
      });
    `;
  } else if (method === 'dbe') {
    const corrNum =
      params.correction === 'divide' ? ABE_CORRECTION_DIVIDE : ABE_CORRECTION_SUBTRACT;
    const rad = params.dbeSampleRadius ?? DEFAULT_DBE_RADIUS;
    const smoothing = params.dbeSmoothing ?? DEFAULT_DBE_SMOOTHING;
    const sampleCoords =
      params.dbeSamples && params.dbeSamples.length >= MIN_CURVE_POINTS
        ? params.dbeSamples
        : buildDefaultDbeSamples(
            params.dbeExcludeCenter !== false,
            params.dbeExcludeCenterX ?? 0.5,
            params.dbeExcludeCenterY ?? 0.5,
            params.dbeExcludeRadiusX ?? DEFAULT_DBE_EXCLUDE_RX,
            params.dbeExcludeRadiusY ?? DEFAULT_DBE_EXCLUDE_RY
          );

    opCode = `
      ${pjsrRequireProcess('DynamicBackgroundExtraction')}
      var img = v.image;
      var w = img.width;
      var h = img.height;
      var nCh = img.numberOfChannels;
      var rad = ${rad};
      var coords = ${JSON.stringify(sampleCoords)};
      var dataRows = [];
      var sampleRows = [];
      for (var i = 0; i < coords.length; ++i) {
        var nx = coords[i][0];
        var ny = coords[i][1];
        var px = Math.round(nx * w);
        var py = Math.round(ny * h);
        img.selectedRect = new Rect(
          Math.max(0, px - rad), Math.max(0, py - rad),
          Math.min(w, px + rad), Math.min(h, py + rad)
        );
        img.selectedChannel = 0;
        var z0 = img.median();
        var z1 = z0;
        var z2 = z0;
        if (nCh >= 3) {
          img.selectedChannel = 1;
          z1 = img.median();
          img.selectedChannel = 2;
          z2 = img.median();
        }
        dataRows.push([nx, ny, z0, 1.0, z1, 1.0, z2, 1.0]);
        // PI 1.9.6 requires numeric isFixed (1) and axialCount in [3..24].
        sampleRows.push([nx, ny, rad, 0, ${DEFAULT_DBE_AXIAL_COUNT}, 1, z0, 1.0, z1, 1.0, z2, 1.0]);
      }
      img.resetSelections();
      var P = new DynamicBackgroundExtraction;
      P.data = dataRows;
      P.samples = sampleRows;
      P.imageWidth = w;
      P.imageHeight = h;
      P.numberOfChannels = nCh;
      P.derivativeOrder = 2;
      P.smoothing = ${smoothing};
      P.tolerance = ${params.tolerance ?? 3.0};
      P.shadowsRelaxation = 5.0;
      P.minSampleFraction = 0.05;
      P.minWeight = 0.50;
      P.defaultSampleRadius = rad;
      P.downsample = 2;
      P.targetCorrection = ${corrNum};
      P.normalize = true;
      P.discardModel = ${params.discardModel !== false ? 'true' : 'false'};
      P.replaceTarget = true;
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('DynamicBackgroundExtraction returned false.');
    `;
  } else {
    // Numeric enum values (1=Subtract, 2=Divide) avoid PI 1.9.x enum rename breakage.
    const corrNum =
      params.correction === 'divide' ? ABE_CORRECTION_DIVIDE : ABE_CORRECTION_SUBTRACT;
    opCode = `
      ${pjsrRequireProcess('AutomaticBackgroundExtractor')}
      var P = new AutomaticBackgroundExtractor;
      P.polyDegree = ${params.polyDegree ?? DEFAULT_ABE_DEGREE};
      P.tolerance = ${params.tolerance ?? 1.0};
      P.targetCorrection = ${corrNum};
      P.normalize = true;
      P.replaceTarget = true;
      P.discardModel = ${params.discardModel !== false ? 'true' : 'false'};
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('AutomaticBackgroundExtractor returned false.');
    `;
  }

  const code = `
    (function() {
      ${pjsrRequireView('v', viewId)}
      ${opCode}
      return 'Gradient removal (' + ${jsStr(method)} + ') applied to ' + v.id;
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code, {
    timeoutMs: method === 'mgc' ? LONG_PROCESS_TIMEOUT_MS : undefined,
  });

  return consoleOutput;
}

export async function execBxt(
  bridge: BridgeClient,
  params: {
    viewId: string;
    correctOnly?: boolean;
    sharpenStars?: number;
    adjustStarHalos?: number;
    sharpenNonstellar?: number;
    automaticPsf?: boolean;
    psfDiameter?: number;
    luminanceOnly?: boolean;
  }
): Promise<string> {
  const code = `
    (function() {
      ${pjsrRequireProcess('BlurXTerminator', 'BlurXTerminator is not installed in PixInsight.')}
      ${pjsrRequireView('v', params.viewId)}
      var P = new BlurXTerminator;
      P.correct_only = ${params.correctOnly ? 'true' : 'false'};
      P.sharpen_stars = ${params.sharpenStars ?? DEFAULT_BXT_SHARPEN_STARS};
      P.adjust_star_halos = ${params.adjustStarHalos ?? 0.0};
      P.sharpen_nonstellar = ${params.sharpenNonstellar ?? DEFAULT_BXT_SHARPEN_NONSTELLAR};
      P.auto_nonstellar_psf = ${params.automaticPsf !== false ? 'true' : 'false'};
      P.nonstellar_diameter = ${params.psfDiameter ?? DEFAULT_BXT_PSF_DIAMETER};
      P.lunar_planetary = ${params.luminanceOnly ? 'true' : 'false'};
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('BlurXTerminator returned false.');
      return 'BlurXTerminator applied to ' + v.id + ' (correct_only=' + P.correct_only + ')';
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code, LONG_PROCESS_TIMEOUT_MS);

  return consoleOutput;
}

export interface NxtParams {
  viewId: string;
  denoise?: number;
  detail?: number;
  iterations?: number;
  enableColorSeparation?: boolean;
  enableFrequencySeparation?: boolean;
  denoiseIntensity?: number;
  denoiseColor?: number;
  denoiseHighFreq?: number;
  denoiseLowFreq?: number;
  denoiseIntensityHighFreq?: number;
  denoiseIntensityLowFreq?: number;
  denoiseColorHighFreq?: number;
  denoiseColorLowFreq?: number;
  frequencyScale?: number;
}

export async function execNxt(bridge: BridgeClient, params: NxtParams): Promise<string> {
  const colorSep = Boolean(params.enableColorSeparation);
  const freqSep = Boolean(params.enableFrequencySeparation);
  const optAssignments: string[] = [
    `if (typeof P.enable_color_separation !== 'undefined') P.enable_color_separation = ${colorSep ? 'true' : 'false'};`,
    `if (typeof P.enable_frequency_separation !== 'undefined') P.enable_frequency_separation = ${freqSep ? 'true' : 'false'};`,
  ];

  // NXT 2.7 reads `denoise` only when both separations are off. With a separation on it reads
  // the per-component strengths, whose defaults (0.90) would silently override `denoise`.
  // So any component strength the caller did not give follows `denoise`.
  const denoise = params.denoise ?? DEFAULT_NXT_DENOISE;
  const follow = (v: number | undefined): number => v ?? denoise;
  if (colorSep && !freqSep) {
    params = { ...params, denoiseIntensity: follow(params.denoiseIntensity) };
  }
  if (freqSep && !colorSep) {
    params = {
      ...params,
      denoiseHighFreq: follow(params.denoiseHighFreq),
      denoiseLowFreq: follow(params.denoiseLowFreq),
    };
  }
  if (freqSep && colorSep) {
    params = {
      ...params,
      denoiseIntensityHighFreq: follow(params.denoiseIntensityHighFreq),
      denoiseIntensityLowFreq: follow(params.denoiseIntensityLowFreq),
    };
  }

  if (params.denoiseIntensity !== undefined) {
    optAssignments.push(`P.denoise_intensity = ${params.denoiseIntensity};`);
  }

  if (params.denoiseColor !== undefined) {
    optAssignments.push(`P.denoise_color = ${params.denoiseColor};`);
  }

  if (params.denoiseHighFreq !== undefined) {
    optAssignments.push(`P.denoise_high_freq = ${params.denoiseHighFreq};`);
  }

  if (params.denoiseLowFreq !== undefined) {
    optAssignments.push(`P.denoise_low_freq = ${params.denoiseLowFreq};`);
  }

  if (params.denoiseIntensityHighFreq !== undefined) {
    optAssignments.push(`P.denoise_intensity_high_freq = ${params.denoiseIntensityHighFreq};`);
  }

  if (params.denoiseIntensityLowFreq !== undefined) {
    optAssignments.push(`P.denoise_intensity_low_freq = ${params.denoiseIntensityLowFreq};`);
  }

  if (params.denoiseColorHighFreq !== undefined) {
    optAssignments.push(`P.denoise_color_high_freq = ${params.denoiseColorHighFreq};`);
  }

  if (params.denoiseColorLowFreq !== undefined) {
    optAssignments.push(`P.denoise_color_low_freq = ${params.denoiseColorLowFreq};`);
  }

  if (params.frequencyScale !== undefined) {
    optAssignments.push(`P.frequency_scale = ${params.frequencyScale};`);
  }

  const code = `
    (function() {
      ${pjsrRequireProcess('NoiseXTerminator', 'NoiseXTerminator is not installed in PixInsight.')}
      ${pjsrRequireView('v', params.viewId)}
      var P = new NoiseXTerminator;
      P.denoise = ${params.denoise ?? DEFAULT_NXT_DENOISE};
      P.detail = ${params.detail ?? DEFAULT_NXT_DETAIL};
      P.iterations = ${params.iterations ?? 1};
      ${optAssignments.join('\n      ')}
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('NoiseXTerminator returned false.');
      var eff = ${
        colorSep && !freqSep
          ? "'intensity=' + P.denoise_intensity + ', color=' + P.denoise_color"
          : freqSep && !colorSep
            ? "'HF=' + P.denoise_high_freq + ', LF=' + P.denoise_low_freq"
            : freqSep && colorSep
              ? "'intensity HF=' + P.denoise_intensity_high_freq + ', intensity LF=' + P.denoise_intensity_low_freq + ', color HF=' + P.denoise_color_high_freq + ', color LF=' + P.denoise_color_low_freq"
              : "'denoise=' + P.denoise"
      };
      return 'NoiseXTerminator applied to ' + v.id + ' (' + eff + ', detail=' + P.detail + ', colorSep=' + ${colorSep ? 'true' : 'false'} + ', freqSep=' + ${freqSep ? 'true' : 'false'} + ')';
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code, LONG_PROCESS_TIMEOUT_MS);

  return consoleOutput;
}

export async function execResample(
  bridge: BridgeClient,
  params: {
    viewId: string;
    method: 'integer_downsample' | 'integer_upsample' | 'resample';
    factor?: number;
    downsamplingMode?: 'Average' | 'Median' | 'Maximum' | 'Minimum';
    scale?: number;
    width?: number;
    height?: number;
    interpolation?:
      | 'Auto'
      | 'MitchellNetravaliFilter'
      | 'Lanczos3'
      | 'Lanczos4'
      | 'BicubicSpline'
      | 'CatmullRomSplineFilter'
      | 'Bilinear';
  }
): Promise<string> {
  let opCode: string;

  if (params.method === 'integer_downsample' || params.method === 'integer_upsample') {
    const factor = params.factor ?? MIN_INT_RESAMPLE_FACTOR;
    const zoomFactor = params.method === 'integer_downsample' ? -factor : factor;
    const downMode = params.downsamplingMode ?? 'Average';
    opCode = `
      var P = new IntegerResample;
      P.zoomFactor = ${zoomFactor};
      P.downsamplingMode = IntegerResample.${downMode};
      P.noGUIMessages = true;
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('IntegerResample returned false.');
    `;
  } else {
    const interp = params.interpolation ?? 'Auto';

    if (params.width !== undefined && params.height !== undefined) {
      opCode = `
        var P = new Resample;
        P.xSize = ${params.width};
        P.ySize = ${params.height};
        P.mode = Resample.AbsolutePixels;
        P.absoluteMode = Resample.ForceWidthAndHeight;
        P.interpolation = Resample.${interp};
        P.noGUIMessages = true;
        var ok = P.executeOn(v);
        if (ok === false) throw new Error('Resample returned false.');
      `;
    } else if (params.scale !== undefined) {
      opCode = `
        var P = new Resample;
        P.xSize = ${params.scale};
        P.ySize = ${params.scale};
        P.mode = Resample.RelativeDimensions;
        P.interpolation = Resample.${interp};
        P.noGUIMessages = true;
        var ok = P.executeOn(v);
        if (ok === false) throw new Error('Resample returned false.');
      `;
    } else {
      throw new Error("method='resample' requires either 'scale' or both 'width' and 'height'.");
    }
  }

  const code = `
    (function() {
      ${pjsrRequireView('v', params.viewId)}
      var beforeW = v.image.width;
      var beforeH = v.image.height;
      ${opCode}
      return JSON.stringify({
        viewId: v.id,
        method: ${jsStr(params.method)},
        beforeWidth: beforeW,
        beforeHeight: beforeH,
        afterWidth: v.image.width,
        afterHeight: v.image.height
      });
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code, DETAIL_PROCESS_TIMEOUT_MS);

  return consoleOutput;
}

export async function execCrop(
  bridge: BridgeClient,
  params: {
    viewIds: string[];
    marginPx?: number;
    left?: number;
    top?: number;
    right?: number;
    bottom?: number;
  }
): Promise<string> {
  const left = params.left ?? params.marginPx ?? 0;
  const top = params.top ?? params.marginPx ?? 0;
  const right = params.right ?? params.marginPx ?? 0;
  const bottom = params.bottom ?? params.marginPx ?? 0;

  if (left === 0 && top === 0 && right === 0 && bottom === 0) {
    throw new Error('Specify marginPx > 0 or at least one of left, top, right, bottom > 0.');
  }

  const idsJson = JSON.stringify(params.viewIds);
  const code = `
    (function() {
      var ids = ${idsJson};
      var views = [];
      for (var i = 0; i < ids.length; ++i) {
        var v = View.viewById(ids[i]);
        if (!v || v.isNull) throw new Error('View not found: ' + ids[i]);
        if (${left} + ${right} >= v.image.width || ${top} + ${bottom} >= v.image.height) {
          throw new Error('Crop margins exceed image dimensions for ' + v.id);
        }
        views.push(v);
      }
      var P = new Crop;
      P.leftMargin = ${-left};
      P.topMargin = ${-top};
      P.rightMargin = ${-right};
      P.bottomMargin = ${-bottom};
      P.mode = Crop.AbsolutePixels;
      P.noGUIMessages = true;
      var results = [];
      for (var j = 0; j < views.length; ++j) {
        var vw = views[j];
        var bw = vw.image.width;
        var bh = vw.image.height;
        var ok = P.executeOn(vw);
        if (ok === false) throw new Error('Crop returned false on ' + vw.id);
        results.push({
          viewId: vw.id,
          beforeWidth: bw,
          beforeHeight: bh,
          afterWidth: vw.image.width,
          afterHeight: vw.image.height
        });
      }
      return JSON.stringify({ margins: { left: ${left}, top: ${top}, right: ${right}, bottom: ${bottom} }, cropped: results });
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code);

  return consoleOutput;
}

export async function execLinearFit(
  bridge: BridgeClient,
  params: {
    referenceViewId: string;
    targetViewId: string;
    rejectLow?: number;
    rejectHigh?: number;
  }
): Promise<string> {
  const rejectLow = params.rejectLow ?? 0.0;
  const rejectHigh = params.rejectHigh ?? DEFAULT_LINEAR_FIT_REJECT_HIGH;
  const code = `
    (function() {
      ${pjsrRequireView('refV', params.referenceViewId)}
      ${pjsrRequireView('targetV', params.targetViewId)}
      var P = new LinearFit;
      P.referenceViewId = refV.id;
      P.rejectLow = ${rejectLow};
      P.rejectHigh = ${rejectHigh};
      var ok = P.executeOn(targetV);
      if (ok === false) throw new Error('LinearFit returned false.');
      return 'LinearFit applied to ' + targetV.id + ' using reference ' + refV.id;
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code);

  return consoleOutput;
}

export interface LrgbCombineParams {
  lViewId: string;
  rgbViewId: string;
  lightnessWeight: number;
  saturationWeight: number;
  outputViewId?: string;
}

/**
 * LRGBCombination always writes into the view it executes on, so an output view
 * is a copy of the RGB view (pixels, keywords, astrometry) made before the combine.
 */
export function buildLrgbCombineCode(params: LrgbCombineParams): string {
  const outputViewId =
    params.outputViewId && params.outputViewId !== params.rgbViewId
      ? params.outputViewId
      : undefined;
  const copySnippet = outputViewId
    ? `
      var existing = ImageWindow.windowById(${jsStr(outputViewId)});
      if (existing && !existing.isNull) {
        throw new Error('Output view ID already exists: ' + ${jsStr(outputViewId)});
      }
      var srcImg = rgbV.image;
      ${pjsrCreateWindowFromImage('outW', 'srcImg', jsStr(outputViewId))}
      outW.mainView.beginProcess(${pjsrUndoNoSwapExpr()});
      outW.mainView.image.assign(srcImg);
      outW.mainView.endProcess();
      try { outW.keywords = rgbV.window.keywords; } catch (eK) {}
      ${pjsrCopyAstrometry('outW', 'rgbV.window')}
      outW.show();
      targetV = outW.mainView;
    `
    : '';

  return `
    (function() {
      ${pjsrRequireView('lV', params.lViewId)}
      ${pjsrRequireView('rgbV', params.rgbViewId)}
      var targetV = rgbV;
      var outW = null;
      ${copySnippet}
      var P = new LRGBCombination;
      P.channels = [
        [false, '', 1.0],
        [false, '', 1.0],
        [false, '', 1.0],
        [true, lV.id, 1.0]
      ];
      P.mL = ${params.lightnessWeight};
      P.mc = ${params.saturationWeight};
      P.noiseReduction = true;
      P.inheritAstrometricSolution = true;
      var ok = P.executeOn(targetV);
      if (ok === false) {
        if (outW !== null) {
          outW.forceClose();
        }
        throw new Error('LRGBCombination failed.');
      }
      if (outW !== null) {
        return 'Combined L (' + lV.id + ') and ' + rgbV.id + ' -> ' + targetV.id;
      }
      return 'Combined L (' + lV.id + ') into ' + rgbV.id;
    })();
  `;
}

export async function execColorSaturation(
  bridge: BridgeClient,
  params: {
    viewId: string;
    points: [number, number][];
    hueShift?: number;
    interpolation?: 'AkimaSubsplines' | 'CubicSpline' | 'Linear';
  }
): Promise<string> {
  const interp = params.interpolation ?? 'AkimaSubsplines';
  const hueShift = params.hueShift ?? 0.0;
  const code = `
    (function() {
      ${pjsrRequireView('v', params.viewId)}
      var P = new ColorSaturation;
      P.HS = ${JSON.stringify(params.points)};
      P.HSt = ColorSaturation.${interp};
      P.hueShift = ${hueShift};
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('ColorSaturation returned false.');
      return 'ColorSaturation applied to ' + v.id + ' (' + ${params.points.length} + ' pts, hueShift=' + ${hueShift} + ')';
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code);

  return consoleOutput;
}

export async function execStretch(
  bridge: BridgeClient,
  params: {
    viewId: string;
    method: 'auto_stf' | 'ghs' | 'ht' | 'arcsinh';
    linked?: boolean;
    shadowsClipping?: number;
    targetBackground?: number;
    ghsD?: number;
    ghsB?: number;
    ghsSP?: number;
    ghsHP?: number;
    ghsLP?: number;
    midtones?: number;
    arcsinhFactor?: number;
  }
): Promise<string> {
  let opCode: string;

  if (params.method === 'auto_stf') {
    opCode = pjsrAutoStfSnippet('v', {
      shadowsClipping: params.shadowsClipping ?? DEFAULT_STF_SHADOWS_CLIP,
      targetBackground: params.targetBackground ?? DEFAULT_STF_TARGET_BG,
      linked: params.linked ?? true,
    });
  } else if (params.method === 'ghs') {
    opCode = `
      ${pjsrRequireProcess('GeneralizedHyperbolicStretch')}
      var P = new GeneralizedHyperbolicStretch;
      P.stretchType = GeneralizedHyperbolicStretch.ST_GeneralisedHyperbolic;
      P.stretchFactor = ${params.ghsD ?? DEFAULT_GHS_D};
      P.localIntensity = ${params.ghsB ?? DEFAULT_GHS_B};
      P.symmetryPoint = ${params.ghsSP ?? DEFAULT_GHS_SP};
      P.highlightProtection = ${params.ghsHP ?? 1.0};
      P.shadowProtection = ${params.ghsLP ?? 0.0};
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('GeneralizedHyperbolicStretch returned false.');
    `;
  } else if (params.method === 'arcsinh') {
    opCode = `
      ${pjsrRequireProcess('ArcsinhStretch')}
      var P = new ArcsinhStretch;
      P.stretch = ${params.arcsinhFactor ?? DEFAULT_ARCSINH_FACTOR};
      P.blackPoint = ${params.shadowsClipping ?? 0.0};
      P.humanWeightedLuminance = true;
      P.protectHighlights = true;
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('ArcsinhStretch returned false.');
    `;
  } else {
    const sc = params.shadowsClipping ?? 0.0;
    const mt = params.midtones ?? DEFAULT_HT_MIDTONES;
    opCode = `
      var P = new HistogramTransformation;
      P.H = [
        [0, 0.5, 1.0, 0.0, 1.0],
        [0, 0.5, 1.0, 0.0, 1.0],
        [0, 0.5, 1.0, 0.0, 1.0],
        [${sc}, ${mt}, 1.0, 0.0, 1.0],
        [0, 0.5, 1.0, 0.0, 1.0]
      ];
      var ok = P.executeOn(v);
      if (ok === false) throw new Error('HistogramTransformation returned false.');
    `;
  }

  const code = `
    (function() {
      ${pjsrRequireView('v', params.viewId)}
      ${opCode}
      return 'Stretch (' + ${jsStr(params.method)} + ') applied to ' + v.id;
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code);

  return consoleOutput;
}

/**
 * Builds the PJSR lines that set a spectrum name and its curve data together.
 */
async function buildSpectrumAssignment(
  bridge: BridgeClient,
  kind: SpectrumKind,
  name: string | undefined,
  nameParameter: string,
  curveParameter: string
): Promise<string> {
  if (!name) {
    return '';
  }

  const entry = await resolveSpectrum(bridge.getConfig().pixinsightPath, kind, name);

  return `P.${nameParameter} = ${jsStr(entry.name)};
            P.${curveParameter} = ${jsStr(entry.data)};`;
}

export function registerProcessingTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'remove_gradient',
    'Remove background light-pollution gradients using MultiscaleGradientCorrection with MARS (mgc — preferred when MARS covers the target after plate_solve + flux_calibrate), edge-pinned DynamicBackgroundExtraction (dbe), GradientCorrection (gc), or AutomaticBackgroundExtractor (abe).',
    {
      viewId: z.string().describe('Open view ID'),
      method: z
        .enum(['gc', 'mgc', 'abe', 'dbe'])
        .default('gc')
        .describe(
          'mgc = MultiscaleGradientCorrection (auto-loads configured MARS .xmars databases; requires plate_solve + flux_calibrate), dbe = edge-pinned DynamicBackgroundExtraction, gc = GradientCorrection, abe = AutomaticBackgroundExtractor'
        ),
      scale: z
        .number()
        .optional()
        .describe(
          'Gradient scale (default 5 for GC; default 384 for MARS MGC, 512-1024 for broad nebulae)'
        ),
      smoothness: z
        .number()
        .optional()
        .describe('Smoothness (default 0.4 for GC, 1.0 for MARS MGC)'),
      useMars: z
        .boolean()
        .default(true)
        .describe(
          'For mgc: enable MARS reference survey database auto-loaded from PixInsight settings'
        ),
      marsDatabaseFiles: z
        .array(z.string())
        .optional()
        .describe(
          'Optional explicit .xmars database file paths (auto-detected from PixInsight settings if omitted)'
        ),
      marsGrayFilter: z
        .string()
        .optional()
        .describe(
          "MARS reference filter for mono views (default 'L'; use 'Ha' or 'OIII' for narrowband)"
        ),
      marsRedFilter: z
        .string()
        .optional()
        .describe("MARS reference filter for Red channel (default 'R')"),
      marsGreenFilter: z
        .string()
        .optional()
        .describe("MARS reference filter for Green channel (default 'G')"),
      marsBlueFilter: z
        .string()
        .optional()
        .describe("MARS reference filter for Blue channel (default 'B')"),
      mgcStructureSeparation: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .describe('MGC structure separation layers (default 3)'),
      mgcEdgeCorrection: z
        .boolean()
        .default(true)
        .describe('For mgc: enable border/edge gradient correction (default true)'),
      polyDegree: z
        .number()
        .int()
        .min(1)
        .max(MAX_ABE_DEGREE)
        .default(DEFAULT_ABE_DEGREE)
        .describe('Polynomial degree for ABE'),
      tolerance: z
        .number()
        .optional()
        .describe('Sample rejection tolerance (ABE default 1.0, DBE default 3.0)'),
      correction: z
        .enum(['subtract', 'divide'])
        .default('subtract')
        .describe('ABE/DBE correction mode'),
      discardModel: z.boolean().default(true).describe('Discard background model window'),
      dbeSamples: z
        .array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]))
        .optional()
        .describe('Optional explicit normalized [x, y] sample coordinates in [0, 1] for DBE'),
      dbeSmoothing: z
        .number()
        .min(MIN_DBE_SMOOTHING)
        .max(MAX_DBE_SMOOTHING)
        .default(DEFAULT_DBE_SMOOTHING)
        .describe('DBE smoothing factor (0.80-0.90 recommended for broad corner gradients)'),
      dbeSampleRadius: z
        .number()
        .int()
        .min(MIN_DBE_RADIUS)
        .max(MAX_DBE_RADIUS)
        .default(DEFAULT_DBE_RADIUS)
        .describe('DBE sample box half-size in pixels (default 60)'),
      dbeExcludeCenter: z
        .boolean()
        .default(true)
        .describe(
          'Exclude a central ellipse from auto-generated DBE samples (protects centered targets/planetary nebulae)'
        ),
      dbeExcludeCenterX: z
        .number()
        .min(0)
        .max(1)
        .default(0.5)
        .describe('DBE exclusion ellipse center X'),
      dbeExcludeCenterY: z
        .number()
        .min(0)
        .max(1)
        .default(0.5)
        .describe('DBE exclusion ellipse center Y'),
      dbeExcludeRadiusX: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_DBE_EXCLUDE_RX)
        .describe('DBE exclusion ellipse X radius'),
      dbeExcludeRadiusY: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_DBE_EXCLUDE_RY)
        .describe('DBE exclusion ellipse Y radius'),
    },
    async (params) => {
      try {
        return okText(await execGradientRemoval(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'plate_solve',
    'Compute an astrometric (WCS) solution on an open view using PixInsight ImageSolver library and report MARS sky coverage for the solved coordinates.',
    {
      viewId: z.string().describe('Open view ID to plate-solve'),
      raDeg: z
        .number()
        .optional()
        .describe('Approximate center RA in degrees (0-360) if missing from FITS header'),
      decDeg: z.number().optional().describe('Approximate center Dec in degrees (-90 to +90)'),
      pixelScaleArcsec: z.number().positive().optional().describe('Image scale in arcsec/pixel'),
      focalLengthMm: z.number().positive().optional().describe('Telescope focal length in mm'),
      pixelSizeUm: z.number().positive().optional().describe('Camera pixel size in microns'),
      distortionCorrection: z
        .boolean()
        .default(true)
        .describe(
          'Fit 2D surface spline distortion model (essential for mosaics to avoid doubled stars on seams)'
        ),
      vizierServer: z
        .string()
        .optional()
        .describe(
          'Optional VizieR mirror URL (falls back to Harvard VizieR automatically if default server fails)'
        ),
    },
    async ({
      viewId,
      raDeg,
      decDeg,
      pixelScaleArcsec,
      focalLengthMm,
      pixelSizeUm,
      distortionCorrection,
      vizierServer,
    }) => {
      const buildSolveCode = (overrideVizier?: string): string => `
        (function() {
          if (typeof ImageSolver !== 'function') {
            throw new Error('ImageSolver library is not loaded in the watcher. Run "npm run setup" and restart pjsr/pixinsight-mcp-watcher.js.');
          }
          ${pjsrRequireView('v', viewId)}
          ${
            overrideVizier
              ? `
                // DataType_Uint8=2 (catalogMode=1 online), DataType_UCString=14, DataType_Boolean=0
                Settings.write('ImageSolver/solver/catalogMode', 2, 1);
                Settings.write('ImageSolver/solver/catalog', 14, 'Gaia DR3');
                Settings.write('ImageSolver/solver/vizierServer', 14, ${jsStr(overrideVizier)});
                Settings.write('ImageSolver/solver/autoMagnitude', 0, true);
              `
              : ''
          }
          var solver = new ImageSolver();
          // prioritizeSettings=false preserves FITS header focal/pixel metadata over last UI run.
          if (typeof solver.initialize === 'function') {
            solver.initialize(v.window, false);
          } else {
            solver.Init(v.window, false);
          }
          if (solver.solverCfg && typeof solver.solverCfg.distortionCorrection === 'boolean') {
            solver.solverCfg.distortionCorrection = ${distortionCorrection ? 'true' : 'false'};
          }
          ${raDeg !== undefined ? `solver.metadata.ra = ${raDeg};` : ''}
          ${decDeg !== undefined ? `solver.metadata.dec = ${decDeg};` : ''}
          ${
            pixelScaleArcsec !== undefined
              ? `solver.metadata.useFocal = false; solver.metadata.resolution = ${pixelScaleArcsec} / 3600.0;`
              : ''
          }
          ${focalLengthMm !== undefined ? `solver.metadata.focal = ${focalLengthMm};` : ''}
          ${pixelSizeUm !== undefined ? `solver.metadata.xpixsz = ${pixelSizeUm};` : ''}
          var ok = (typeof solver.solveImage === 'function')
            ? solver.solveImage(v.window)
            : solver.SolveImage(v.window);
          // PI 1.9.6 ImageSolver.solveImage() returns undefined on success and attaches WCS to v.window.
          if (ok === false || !v.window.hasAstrometricSolution) {
            throw new Error('ImageSolver could not solve ' + v.id + '. Provide raDeg, decDeg, and pixelScaleArcsec hints.');
          }
          var hasDistortion = false;
          try {
            hasDistortion = Boolean(
              solver.metadata.useDistortionModel ||
              v.hasProperty('AstrometricSolution:ControlPoints:Image') ||
              v.hasProperty('PCL:AstrometricSolution:SplineWorldTransformation:ControlPoints:Image') ||
              v.hasProperty('PCL:AstrometricSolution:SplineWorldTransformation')
            );
          } catch (eD) {}
          return JSON.stringify({
            viewId: v.id,
            solved: v.window.hasAstrometricSolution,
            hasDistortionModel: hasDistortion,
            raDeg: solver.metadata.ra,
            decDeg: solver.metadata.dec,
            pixelScaleArcsec: solver.metadata.resolution * 3600.0
          });
        })();
      `;

      try {
        let result: {
          parsed?: {
            viewId: string;
            solved: boolean;
            raDeg: number;
            decDeg: number;
            pixelScaleArcsec: number;
          };
          consoleOutput: string;
        };

        try {
          result = await bridge.executePjsr(buildSolveCode(vizierServer), {
            timeoutMs: SOLVE_TIMEOUT_MS,
            useSolverRunner: true,
          });
        } catch (firstErr) {
          if (vizierServer) {
            throw firstErr;
          }

          await sendProtocolLog(server, 'warning', 'plate_solve', {
            message: 'Default Strasbourg VizieR failed; falling back to Harvard VizieR mirror.',
            fallbackServer: HARVARD_VIZIER_SERVER,
            error: getErrorMessage(firstErr),
          });

          result = await bridge.executePjsr(buildSolveCode(HARVARD_VIZIER_SERVER), {
            timeoutMs: SOLVE_TIMEOUT_MS,
            useSolverRunner: true,
          });
        }

        if (
          result.parsed &&
          Number.isFinite(result.parsed.raDeg) &&
          Number.isFinite(result.parsed.decDeg)
        ) {
          const marsCoverage = await checkMarsCoverage(result.parsed.raDeg, result.parsed.decDeg);

          return okText(
            `Plate solve result: ${JSON.stringify({ ...result.parsed, marsCoverage })}`
          );
        }

        return okText(`Plate solve result: ${result.consoleOutput}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'flux_calibrate',
    'Run SpectrophotometricFluxCalibration (SPFC) on a plate-solved linear view using local Gaia DR3/SP data. Filter and QE names are resolved to curve data from the PixInsight filters.xspd database. Required before MultiscaleGradientCorrection (MGC) with MARS.',
    {
      viewId: z.string().describe('Open plate-solved linear view ID'),
      narrowbandMode: z
        .boolean()
        .default(false)
        .describe('Enable narrowband mode for mono Ha/OIII views'),
      grayFilterName: z.string().optional().describe('Optional mono broadband filter curve name'),
      redFilterName: z.string().optional().describe('Optional Red filter curve name'),
      greenFilterName: z.string().optional().describe('Optional Green filter curve name'),
      blueFilterName: z.string().optional().describe('Optional Blue filter curve name'),
      qeCurveName: z.string().optional().describe('Optional camera sensor QE curve name'),
      grayFilterWavelength: z
        .number()
        .positive()
        .optional()
        .describe('Narrowband mono wavelength in nm (e.g. 656.3 for Ha, 500.7 for OIII)'),
      grayFilterBandwidth: z
        .number()
        .positive()
        .optional()
        .describe('Narrowband mono filter FWHM bandwidth in nm (e.g. 3.0 or 5.0)'),
      generateGraphs: z
        .boolean()
        .default(false)
        .describe('Generate SPFC diagnostic scatter graphs (default false)'),
    },
    async (params) => {
      try {
        const grayAssignment = await buildSpectrumAssignment(
          bridge,
          'filter',
          params.grayFilterName,
          'grayFilterName',
          'grayFilterTrCurve'
        );
        const redAssignment = await buildSpectrumAssignment(
          bridge,
          'filter',
          params.redFilterName,
          'redFilterName',
          'redFilterTrCurve'
        );
        const greenAssignment = await buildSpectrumAssignment(
          bridge,
          'filter',
          params.greenFilterName,
          'greenFilterName',
          'greenFilterTrCurve'
        );
        const blueAssignment = await buildSpectrumAssignment(
          bridge,
          'filter',
          params.blueFilterName,
          'blueFilterName',
          'blueFilterTrCurve'
        );
        const qeAssignment = await buildSpectrumAssignment(
          bridge,
          'filter',
          params.qeCurveName,
          'deviceQECurveName',
          'deviceQECurve'
        );
        const code = `
          (function() {
            ${pjsrRequireProcess('SpectrophotometricFluxCalibration')}
            ${pjsrRequireView('v', params.viewId)}
            if (!v.window.hasAstrometricSolution) {
              throw new Error('View ' + v.id + ' has no astrometric solution. Run plate_solve first.');
            }
            var P = new SpectrophotometricFluxCalibration;
            P.narrowbandMode = ${params.narrowbandMode ? 'true' : 'false'};
            ${grayAssignment}
            ${redAssignment}
            ${greenAssignment}
            ${blueAssignment}
            ${qeAssignment}
            ${params.grayFilterWavelength !== undefined ? `P.grayFilterWavelength = ${params.grayFilterWavelength};` : ''}
            ${params.grayFilterBandwidth !== undefined ? `P.grayFilterBandwidth = ${params.grayFilterBandwidth};` : ''}
            P.generateGraphs = ${params.generateGraphs ? 'true' : 'false'};
            var ok = P.executeOn(v);
            if (ok === false) {
              throw new Error('SpectrophotometricFluxCalibration returned false on ' + v.id + '. Verify local Gaia DR3/SP database is configured in PixInsight.');
            }
            // SPFC stores its result as view properties; the process instance fields stay empty.
            function spfcProperty(id) {
              var value = v.propertyValue('PCL:SPFC:' + id);
              if (value === undefined || value === null) return null;
              return (typeof value === 'object' && value.length !== undefined)
                ? Array.prototype.slice.call(value)
                : value;
            }
            return JSON.stringify({
              viewId: v.id,
              narrowbandMode: P.narrowbandMode,
              scaleFactors: spfcProperty('ScaleFactors'),
              starCounts: spfcProperty('Counts'),
              sigmas: spfcProperty('Sigmas')
            });
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code, {
          timeoutMs: SOLVE_TIMEOUT_MS,
        });

        return okText(`Flux calibration (SPFC) applied: ${consoleOutput}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'color_calibrate',
    'Calibrate broadband color using SpectrophotometricColorCalibration (SPCC), PhotometricColorCalibration (PCC), or BackgroundNeutralization (BN). SPCC requires a plate-solved image.',
    {
      viewId: z.string().describe('Open RGB view ID'),
      method: z
        .enum(['spcc', 'pcc', 'bn'])
        .default('spcc')
        .describe(
          'spcc = SpectrophotometricColorCalibration, pcc = PhotometricColorCalibration, bn = BackgroundNeutralization'
        ),
      whiteReference: z
        .string()
        .default('Average Spiral Galaxy')
        .describe('SPCC white reference spectrum name'),
      qeCurve: z
        .string()
        .optional()
        .describe("Optional SPCC sensor QE curve name (e.g. 'Ideal QE Curve' or 'Sony IMX571')"),
      redFilter: z.string().optional().describe('Optional SPCC red filter curve name'),
      greenFilter: z.string().optional().describe('Optional SPCC green filter curve name'),
      blueFilter: z.string().optional().describe('Optional SPCC blue filter curve name'),
      backgroundNeutralization: z
        .boolean()
        .default(true)
        .describe('Enable background neutralization inside SPCC'),
    },
    async (params) => {
      try {
        let opCode: string;

        if (params.method === 'bn') {
          opCode = `
            var P = new BackgroundNeutralization;
            P.upperLimit = 0.1;
            P.mode = BackgroundNeutralization.RescaleAsNeeded;
            var ok = P.executeOn(v);
            if (ok === false) throw new Error('BackgroundNeutralization returned false.');
          `;
        } else if (params.method === 'pcc') {
          opCode = `
            ${pjsrRequireProcess('PhotometricColorCalibration')}
            var P = new PhotometricColorCalibration;
            var ok = P.executeOn(v);
            if (ok === false) throw new Error('PhotometricColorCalibration returned false.');
          `;
        } else {
          const whiteAssignment = await buildSpectrumAssignment(
            bridge,
            'whiteReference',
            params.whiteReference,
            'whiteReferenceName',
            'whiteReferenceSpectrum'
          );
          const qeAssignment = await buildSpectrumAssignment(
            bridge,
            'filter',
            params.qeCurve,
            'deviceQECurveName',
            'deviceQECurve'
          );
          const redAssignment = await buildSpectrumAssignment(
            bridge,
            'filter',
            params.redFilter,
            'redFilterName',
            'redFilterTrCurve'
          );
          const greenAssignment = await buildSpectrumAssignment(
            bridge,
            'filter',
            params.greenFilter,
            'greenFilterName',
            'greenFilterTrCurve'
          );
          const blueAssignment = await buildSpectrumAssignment(
            bridge,
            'filter',
            params.blueFilter,
            'blueFilterName',
            'blueFilterTrCurve'
          );

          opCode = `
            ${pjsrRequireProcess('SpectrophotometricColorCalibration')}
            if (!v.window.hasAstrometricSolution) {
              throw new Error('SPCC requires an astrometric solution. Run plate_solve first.');
            }
            var P = new SpectrophotometricColorCalibration;
            ${whiteAssignment}
            P.neutralizeBackground = ${params.backgroundNeutralization ? 'true' : 'false'};
            ${qeAssignment}
            ${redAssignment}
            ${greenAssignment}
            ${blueAssignment}
            var ok = P.executeOn(v);
            if (ok === false) {
              // PI 1.9.5 can require regenerating WCS metadata after gradient correction.
              try { v.window.updateAstrometryMetadata(); v.window.regenerateAstrometricSolution(); } catch (eR) {}
              ok = P.executeOn(v);
            }
            if (ok === false) throw new Error('SPCC returned false.');
          `;
        }

        const code = `
          (function() {
            ${pjsrRequireView('v', params.viewId)}
            ${opCode}
            return 'Color calibration (' + ${jsStr(params.method)} + ') applied to ' + v.id;
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code, SOLVE_TIMEOUT_MS);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'run_bxt',
    'Run BlurXTerminator on an open linear image (optical aberration correction or deconvolution sharpening).',
    {
      viewId: z.string().describe('Open view ID'),
      correctOnly: z
        .boolean()
        .default(false)
        .describe('True = correct optical/guiding aberrations only (run before SPCC)'),
      sharpenStars: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_BXT_SHARPEN_STARS)
        .describe('Star sharpening (0-1)'),
      adjustStarHalos: z
        .number()
        .min(MIN_HALO_ADJUST)
        .max(MAX_HALO_ADJUST)
        .default(0.0)
        .describe('Star halo adjustment (-0.5 to 0.5)'),
      sharpenNonstellar: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_BXT_SHARPEN_NONSTELLAR)
        .describe('Non-stellar detail sharpening (0-1)'),
      automaticPsf: z.boolean().default(true).describe('Automatic PSF estimation'),
      psfDiameter: z
        .number()
        .min(1)
        .max(MAX_BXT_PSF_DIAMETER)
        .default(DEFAULT_BXT_PSF_DIAMETER)
        .describe('Manual PSF diameter when automaticPsf=false'),
      luminanceOnly: z.boolean().default(false).describe('Process luminance only'),
    },
    async (params) => {
      try {
        return okText(await execBxt(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'run_nxt',
    'Run NoiseXTerminator on an open linear or stretched image, with optional NXT v3 color and frequency separation controls.',
    {
      viewId: z.string().describe('Open view ID'),
      denoise: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_NXT_DENOISE)
        .describe(
          'Overall denoise strength (0-1). With a separation enabled it also sets every intensity (luminance) strength not given explicitly; color strengths keep their own values'
        ),
      detail: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_NXT_DETAIL)
        .describe('Detail preservation (0-1)'),
      iterations: z
        .number()
        .int()
        .min(1)
        .max(MAX_NXT_ITERATIONS)
        .default(1)
        .describe('Number of iterations'),
      enableColorSeparation: z
        .boolean()
        .default(false)
        .describe('NXT v3: separate luminance (intensity) and chrominance (color) denoising'),
      enableFrequencySeparation: z
        .boolean()
        .default(false)
        .describe('NXT v3: separate high-frequency grain and low-frequency mottle denoising'),
      denoiseIntensity: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 intensity denoise (when enableColorSeparation=true, freq=false)'),
      denoiseColor: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 color denoise (when enableColorSeparation=true, freq=false)'),
      denoiseHighFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 high-frequency denoise (when freq=true, color=false)'),
      denoiseLowFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 low-frequency denoise (when freq=true, color=false)'),
      denoiseIntensityHighFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 high-frequency intensity denoise (when color=true and freq=true)'),
      denoiseIntensityLowFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 low-frequency intensity denoise (when color=true and freq=true)'),
      denoiseColorHighFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 high-frequency color denoise (when color=true and freq=true)'),
      denoiseColorLowFreq: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('NXT v3 low-frequency color denoise (when color=true and freq=true)'),
      frequencyScale: z
        .number()
        .min(1)
        .max(MAX_NXT_FREQ_SCALE)
        .optional()
        .describe(`NXT v3 frequency crossover scale in pixels (default ${DEFAULT_NXT_FREQ_SCALE})`),
    },
    async (params) => {
      try {
        return okText(await execNxt(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'resample_image',
    'Resample an open view using IntegerResample (exact 2x2 binning back to 1.0x after 2x Drizzle + BXT) or fractional Resample.',
    {
      viewId: z.string().describe('Open view ID'),
      method: z
        .enum(['integer_downsample', 'integer_upsample', 'resample'])
        .default('integer_downsample')
        .describe(
          'integer_downsample uses IntegerResample (negative zoomFactor), integer_upsample uses positive zoomFactor, resample uses fractional Resample'
        ),
      factor: z
        .number()
        .int()
        .min(MIN_INT_RESAMPLE_FACTOR)
        .max(MAX_INT_RESAMPLE_FACTOR)
        .default(MIN_INT_RESAMPLE_FACTOR)
        .describe('Integer factor (default 2 -> zoomFactor -2 for exact 2x->1x downsample)'),
      downsamplingMode: z
        .enum(['Average', 'Median', 'Maximum', 'Minimum'])
        .default('Average')
        .describe('IntegerResample downsampling kernel (Average maximizes SNR)'),
      scale: z
        .number()
        .min(MIN_RESAMPLE_SCALE)
        .max(MAX_RESAMPLE_SCALE)
        .optional()
        .describe("Relative scale factor for method='resample' (e.g. 0.75)"),
      width: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Absolute target width in pixels for method='resample'"),
      height: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Absolute target height in pixels for method='resample'"),
      interpolation: z
        .enum([
          'Auto',
          'MitchellNetravaliFilter',
          'Lanczos3',
          'Lanczos4',
          'BicubicSpline',
          'CatmullRomSplineFilter',
          'Bilinear',
        ])
        .default('Auto')
        .describe("Interpolation filter for method='resample'"),
    },
    async (params) => {
      try {
        return okText(await execResample(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'crop_image',
    'Apply an identical inward pixel crop to one or more open views (for synchronized border cleanup across SHO/LRGB channels).',
    {
      viewIds: z.array(z.string()).min(1).describe('One or more open view IDs to crop identically'),
      marginPx: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Uniform inward border crop in pixels on all 4 sides'),
      left: z.number().int().min(0).optional().describe('Inward left margin in pixels'),
      top: z.number().int().min(0).optional().describe('Inward top margin in pixels'),
      right: z.number().int().min(0).optional().describe('Inward right margin in pixels'),
      bottom: z.number().int().min(0).optional().describe('Inward bottom margin in pixels'),
    },
    async (params) => {
      try {
        return okText(await execCrop(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'linear_fit',
    'Match linear channel background and flux scale to a reference channel using PixInsight LinearFit.',
    {
      referenceViewId: z
        .string()
        .describe('Reference channel view ID (typically lowest-noise master)'),
      targetViewId: z.string().describe('Target channel view ID to fit in place'),
      rejectLow: z
        .number()
        .min(0)
        .max(MAX_LINEAR_FIT_REJECT_LOW)
        .default(0.0)
        .describe('Low pixel rejection limit (default 0.0)'),
      rejectHigh: z
        .number()
        .min(MIN_LINEAR_FIT_REJECT_HIGH)
        .max(1.0)
        .default(DEFAULT_LINEAR_FIT_REJECT_HIGH)
        .describe('High pixel rejection limit (default 0.92)'),
    },
    async (params) => {
      try {
        return okText(await execLinearFit(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'color_saturation',
    'Selectively boost or attenuate saturation across specific hue ranges using PixInsight ColorSaturation.',
    {
      viewId: z.string().describe('Open RGB view ID'),
      points: z
        .array(z.tuple([z.number().min(0).max(1), z.number().min(-1).max(MAX_COLOR_SAT_BOOST)]))
        .min(MIN_CURVE_POINTS)
        .describe(
          'Ordered [hue, saturationDelta] points where hue is in [0,1] (0=red, 0.17=yellow, 0.33=green, 0.5=cyan, 0.67=blue, 0.83=magenta, 1=red) and delta is in [-1, 5]'
        ),
      hueShift: z
        .number()
        .min(MIN_HUE_SHIFT)
        .max(MAX_HUE_SHIFT)
        .default(0.0)
        .describe('Optional hue axis shift (-0.5 to 0.5)'),
      interpolation: z
        .enum(['AkimaSubsplines', 'CubicSpline', 'Linear'])
        .default('AkimaSubsplines')
        .describe('Curve interpolation mode'),
    },
    async (params) => {
      try {
        return okText(await execColorSaturation(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'stretch_image',
    'Permanently stretch an image using auto_stf (MTF), GeneralizedHyperbolicStretch (ghs), manual HistogramTransformation (ht), or ArcsinhStretch (arcsinh).',
    {
      viewId: z.string().describe('Open view ID'),
      method: z
        .enum(['auto_stf', 'ghs', 'ht', 'arcsinh'])
        .default('auto_stf')
        .describe('Algorithm'),
      linked: z.boolean().default(true).describe('Link RGB channels during auto_stf'),
      shadowsClipping: z
        .number()
        .optional()
        .describe(
          'Shadows clip (MAD units for auto_stf e.g. -2.8, or 0-1 black point for ht/arcsinh)'
        ),
      targetBackground: z
        .number()
        .min(MIN_STF_TARGET_BG)
        .max(MAX_STF_TARGET_BG)
        .default(DEFAULT_STF_TARGET_BG)
        .describe('Target background median for auto_stf'),
      ghsD: z
        .number()
        .min(0)
        .max(MAX_GHS_D)
        .default(DEFAULT_GHS_D)
        .describe('GHS stretch factor (D)'),
      ghsB: z
        .number()
        .min(MIN_GHS_B)
        .max(MAX_GHS_B)
        .default(DEFAULT_GHS_B)
        .describe('GHS local intensity (b)'),
      ghsSP: z.number().min(0).max(1).default(DEFAULT_GHS_SP).describe('GHS symmetry point (SP)'),
      ghsHP: z.number().min(0).max(1).default(1.0).describe('GHS highlight protection (HP)'),
      ghsLP: z.number().min(0).max(1).default(0.0).describe('GHS shadow protection (LP)'),
      midtones: z
        .number()
        .min(MIN_HT_MIDTONES)
        .max(MAX_HT_MIDTONES)
        .default(DEFAULT_HT_MIDTONES)
        .describe('Manual HT midtones balance'),
      arcsinhFactor: z
        .number()
        .min(1)
        .max(MAX_ARCSINH_FACTOR)
        .default(DEFAULT_ARCSINH_FACTOR)
        .describe('Arcsinh stretch factor'),
    },
    async (params) => {
      try {
        return okText(await execStretch(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'apply_curves',
    'Apply a CurvesTransformation spline to an open image on a chosen channel.',
    {
      viewId: z.string().describe('Open view ID'),
      channel: z
        .enum(['rgb', 'red', 'green', 'blue', 'lightness', 'saturation', 'a', 'b', 'hue', 'cie_c'])
        .default('rgb')
        .describe('Target curve channel'),
      points: z
        .array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]))
        .min(MIN_CURVE_POINTS)
        .describe(
          'Ordered [x, y] control points in [0, 1], e.g. [[0,0],[0.25,0.20],[0.75,0.82],[1,1]]'
        ),
    },
    async ({ viewId, channel, points }) => {
      try {
        const chMap: Record<string, string> = {
          rgb: 'K',
          red: 'R',
          green: 'G',
          blue: 'B',
          lightness: 'L',
          saturation: 'S',
          a: 'a',
          b: 'b',
          hue: 'H',
          cie_c: 'c',
        };
        const prop = chMap[channel];
        const code = `
          (function() {
            ${pjsrRequireView('v', viewId)}
            var P = new CurvesTransformation;
            P.${prop} = ${JSON.stringify(points)};
            var ok = P.executeOn(v);
            if (ok === false) throw new Error('CurvesTransformation returned false.');
            return 'Applied Curves (' + ${jsStr(channel)} + ', ' + ${points.length} + ' pts) to ' + v.id;
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'remove_green_cast',
    'Apply SCNR to remove green cast from a color image.',
    {
      viewId: z.string().describe('Open RGB view ID'),
      amount: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_SCNR_AMOUNT)
        .describe('SCNR removal amount (0-1)'),
      protectionMethod: z
        .enum(['average_neutral', 'maximum_neutral'])
        .default('average_neutral')
        .describe('SCNR protection method'),
    },
    async ({ viewId, amount, protectionMethod }) => {
      try {
        const methodConst =
          protectionMethod === 'maximum_neutral' ? 'SCNR.MaximumNeutral' : 'SCNR.AverageNeutral';
        const code = `
          (function() {
            ${pjsrRequireView('v', viewId)}
            var P = new SCNR;
            P.colorToRemove = SCNR.Green;
            P.amount = ${amount};
            P.protectionMethod = ${methodConst};
            P.preserveLightness = true;
            var ok = P.executeOn(v);
            if (ok === false) throw new Error('SCNR returned false.');
            return 'SCNR applied to ' + v.id + ' (amount=' + ${amount} + ')';
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'combine_channels',
    'Combine mono or color channels for RGB, LRGB, HaRGB, SHO (Hubble or Foraxx), HOO, dynamic hoo_foraxx (synthetic third channel), flux-matched hoo_stars (synthetic RGB stars), or weighted synthetic_luminance workflows.',
    {
      mode: z
        .enum([
          'rgb',
          'lrgb',
          'hargb',
          'sho',
          'sho_foraxx',
          'hoo',
          'hoo_foraxx',
          'hoo_stars',
          'synthetic_luminance',
        ])
        .describe('Channel combination workflow'),
      outputViewId: z
        .string()
        .optional()
        .describe(
          'New view ID for RGB/SHO/HOO/hoo_foraxx/hoo_stars/synthetic_luminance creation (lrgb and hargb modify rgbViewId unless outputViewId is set)'
        ),
      rViewId: z.string().optional().describe('Red channel view ID (for rgb)'),
      gViewId: z.string().optional().describe('Green channel view ID (for rgb)'),
      bViewId: z.string().optional().describe('Blue channel view ID (for rgb)'),
      lViewId: z.string().optional().describe('Luminance view ID (for lrgb)'),
      rgbViewId: z.string().optional().describe('RGB view ID (for lrgb, hargb)'),
      sViewId: z
        .string()
        .optional()
        .describe('SII view ID (for sho, sho_foraxx, synthetic_luminance)'),
      haViewId: z
        .string()
        .optional()
        .describe('Ha view ID (for hargb, sho, sho_foraxx, hoo, synthetic_luminance)'),
      oViewId: z
        .string()
        .optional()
        .describe('OIII view ID (for sho, sho_foraxx, hoo, synthetic_luminance)'),
      haStrength: z
        .number()
        .min(0)
        .max(MAX_HA_STRENGTH)
        .default(DEFAULT_HA_STRENGTH)
        .describe('Ha injection strength for hargb'),
      haWeight: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_SYNTH_HA_WEIGHT)
        .describe('Ha weight for synthetic_luminance (normalized automatically, default 0.6)'),
      oWeight: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_SYNTH_O_WEIGHT)
        .describe('OIII weight for synthetic_luminance (normalized automatically, default 0.3)'),
      sWeight: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_SYNTH_S_WEIGHT)
        .describe('SII weight for synthetic_luminance (normalized automatically, default 0.1)'),
      lightnessWeight: z
        .number()
        .min(MIN_LRGB_WEIGHT)
        .max(1.0)
        .default(DEFAULT_LRGB_WEIGHT)
        .describe('LRGBCombination transfer lightness weight (default 0.5)'),
      saturationWeight: z
        .number()
        .min(MIN_LRGB_WEIGHT)
        .max(1.0)
        .default(DEFAULT_LRGB_WEIGHT)
        .describe('LRGBCombination saturation weight (default 0.5)'),
    },
    async (params) => {
      try {
        let code: string;

        if (params.mode === 'rgb') {
          if (!params.rViewId || !params.gViewId || !params.bViewId) {
            return errText("rViewId, gViewId, and bViewId are required for mode='rgb'.");
          }

          const outId = params.outputViewId || 'RGB_combined';
          code = `
            (function() {
              ${pjsrRequireView('rV', params.rViewId)}
              ${pjsrRequireView('gV', params.gViewId)}
              ${pjsrRequireView('bV', params.bViewId)}
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = ${jsStr(params.rViewId)};
              P.expression1 = ${jsStr(params.gViewId)};
              P.expression2 = ${jsStr(params.bViewId)};
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.RGB;
              var ok = P.executeOn(rV);
              if (ok === false) throw new Error('RGB combine failed.');
              return 'Combined RGB -> ' + ${jsStr(outId)};
            })();
          `;
        } else if (params.mode === 'lrgb') {
          if (!params.lViewId || !params.rgbViewId) {
            return errText("lViewId and rgbViewId are required for mode='lrgb'.");
          }

          code = buildLrgbCombineCode({
            lViewId: params.lViewId,
            rgbViewId: params.rgbViewId,
            lightnessWeight: params.lightnessWeight,
            saturationWeight: params.saturationWeight,
            outputViewId: params.outputViewId,
          });
        } else if (params.mode === 'hargb') {
          if (!params.rgbViewId || !params.haViewId) {
            return errText("rgbViewId and haViewId are required for mode='hargb'.");
          }

          const q = params.haStrength;
          const createNew = Boolean(params.outputViewId);
          code = `
            (function() {
              ${pjsrRequireView('rgbV', params.rgbViewId)}
              ${pjsrRequireView('haV', params.haViewId)}
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = 'min(1, $T[0] + ' + ${q} + ' * max(0, ' + haV.id + ' - med(' + haV.id + ')))';
              P.expression1 = '$T[1]';
              P.expression2 = 'min(1, $T[2] + ' + (${q} * ${HA_BLUE_RATIO}) + ' * max(0, ' + haV.id + ' - med(' + haV.id + ')))';
              P.createNewImage = ${createNew ? 'true' : 'false'};
              ${params.outputViewId ? `P.newImageId = ${jsStr(params.outputViewId)}; P.newImageColorSpace = PixelMath.RGB;` : ''}
              var ok = P.executeOn(rgbV);
              if (ok === false) throw new Error('HaRGB blend failed.');
              return 'Injected Ha (' + haV.id + ') into ' + ${jsStr(params.outputViewId || params.rgbViewId)};
            })();
          `;
        } else if (params.mode === 'sho' || params.mode === 'sho_foraxx') {
          if (!params.sViewId || !params.haViewId || !params.oViewId) {
            return errText('sViewId, haViewId, and oViewId are required for SHO modes.');
          }

          const outId =
            params.outputViewId || (params.mode === 'sho_foraxx' ? 'SHO_Foraxx' : 'SHO_combined');
          const s = params.sViewId;
          const h = params.haViewId;
          const o = params.oViewId;
          const rExpr = params.mode === 'sho_foraxx' ? `(${o}^~${o})*${s} + ~(${o}^~${o})*${h}` : s;
          const gExpr =
            params.mode === 'sho_foraxx'
              ? `((${o}*${h})^~(${o}*${h}))*${h} + ~((${o}*${h})^~(${o}*${h}))*${o}`
              : h;
          const bExpr = o;

          code = `
            (function() {
              ${pjsrRequireView('sV', s)}
              ${pjsrRequireView('hV', h)}
              ${pjsrRequireView('oV', o)}
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = ${jsStr(rExpr)};
              P.expression1 = ${jsStr(gExpr)};
              P.expression2 = ${jsStr(bExpr)};
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.RGB;
              var ok = P.executeOn(hV);
              if (ok === false) throw new Error('SHO combine failed.');
              return 'Combined ' + ${jsStr(params.mode)} + ' -> ' + ${jsStr(outId)};
            })();
          `;
        } else if (params.mode === 'synthetic_luminance') {
          const contributors: { viewId: string; weight: number; varName: string }[] = [];

          if (params.haViewId && params.haWeight > 0) {
            contributors.push({ viewId: params.haViewId, weight: params.haWeight, varName: 'haV' });
          }

          if (params.oViewId && params.oWeight > 0) {
            contributors.push({ viewId: params.oViewId, weight: params.oWeight, varName: 'oV' });
          }

          if (params.sViewId && params.sWeight > 0) {
            contributors.push({ viewId: params.sViewId, weight: params.sWeight, varName: 'sV' });
          }

          if (contributors.length === 0) {
            return errText(
              "Provide at least one view (haViewId, oViewId, or sViewId) with positive weight for mode='synthetic_luminance'."
            );
          }

          const totalWeight = contributors.reduce((sum, item) => sum + item.weight, 0);
          const expr = contributors
            .map((item) => `(${(item.weight / totalWeight).toFixed(4)} * ${item.viewId})`)
            .join(' + ');
          const outId = params.outputViewId || 'L_synth';
          const requires = contributors
            .map((item) => pjsrRequireView(item.varName, item.viewId))
            .join('\n              ');
          const anchorVar = contributors[0].varName;

          code = `
            (function() {
              ${requires}
              var P = new PixelMath;
              P.useSingleExpression = true;
              P.expression = ${jsStr(expr)};
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.Gray;
              var ok = P.executeOn(${anchorVar});
              if (ok === false) throw new Error('Synthetic luminance combine failed.');
              return 'Created synthetic luminance -> ' + ${jsStr(outId)} + ' (' + ${jsStr(expr)} + ')';
            })();
          `;
        } else if (params.mode === 'hoo_foraxx') {
          if (!params.haViewId || !params.oViewId) {
            return errText("haViewId and oViewId are required for mode='hoo_foraxx'.");
          }

          const outId = params.outputViewId || 'HOO_Foraxx';
          const h = params.haViewId;
          const o = params.oViewId;
          const gExpr = `0.60 * (((${o} * ${h})^~(${o} * ${h})) * ${h} + ~((${o} * ${h})^~(${o} * ${h})) * ${o}) + 0.40 * (0.28 * ${h} + 0.72 * ${o})`;
          const bExpr = `min(1, 0.92 * ${o} + 0.08 * ${h})`;

          code = `
            (function() {
              ${pjsrRequireView('hV', h)}
              ${pjsrRequireView('oV', o)}
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = ${jsStr(h)};
              P.expression1 = ${jsStr(gExpr)};
              P.expression2 = ${jsStr(bExpr)};
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.RGB;
              var ok = P.executeOn(hV);
              if (ok === false) throw new Error('HOO Foraxx combine failed.');
              return 'Combined hoo_foraxx (dynamic synthetic third channel) -> ' + ${jsStr(outId)};
            })();
          `;
        } else if (params.mode === 'hoo_stars') {
          if (!params.haViewId || !params.oViewId) {
            return errText("haViewId and oViewId are required for mode='hoo_stars'.");
          }

          const outId = params.outputViewId || 'HOO_RGB_Stars';
          const h = params.haViewId;
          const o = params.oViewId;

          code = `
            (function() {
              ${pjsrRequireView('hV', h)}
              ${pjsrRequireView('oV', o)}
              var hMean = hV.image.mean();
              var hStd = hV.image.stdDev();
              var oMean = oV.image.mean();
              var oStd = oV.image.stdDev();
              var stdRatio = oStd > 1e-6 ? (hStd / oStd) : 1.0;
              var meanRatio = oMean > 1e-6 ? (hMean / oMean) : 1.0;
              var gain = Math.max(0.4, Math.min(1.5, 0.5 * stdRatio + 0.5 * meanRatio));
              var gStr = gain.toFixed(4);
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = ${jsStr(h)};
              P.expression1 = 'min(1, 0.52 * ' + hV.id + ' + 0.48 * min(1, ' + gStr + ' * ' + oV.id + '))';
              P.expression2 = 'min(1, ' + gStr + ' * ' + oV.id + ')';
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.RGB;
              var ok = P.executeOn(hV);
              if (ok === false) throw new Error('HOO synthetic RGB stars combine failed.');
              return 'Synthesized flux-matched RGB stars -> ' + ${jsStr(outId)} + ' (o3Gain=' + gStr + ')';
            })();
          `;
        } else {
          if (!params.haViewId || !params.oViewId) {
            return errText("haViewId and oViewId are required for mode='hoo'.");
          }

          const outId = params.outputViewId || 'HOO_combined';
          code = `
            (function() {
              ${pjsrRequireView('hV', params.haViewId)}
              ${pjsrRequireView('oV', params.oViewId)}
              var P = new PixelMath;
              P.useSingleExpression = false;
              P.expression = ${jsStr(params.haViewId)};
              P.expression1 = ${jsStr(`0.15 * ${params.haViewId} + 0.85 * ${params.oViewId}`)};
              P.expression2 = ${jsStr(params.oViewId)};
              P.createNewImage = true;
              P.newImageId = ${jsStr(outId)};
              P.newImageColorSpace = PixelMath.RGB;
              var ok = P.executeOn(hV);
              if (ok === false) throw new Error('HOO combine failed.');
              return 'Combined HOO -> ' + ${jsStr(outId)};
            })();
          `;
        }

        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'enhance_detail',
    'Enhance local contrast or compress dynamic range using LocalHistogramEqualization (lhe) or HDRMultiscaleTransform (hdrmt).',
    {
      viewId: z.string().describe('Open stretched view ID'),
      method: z.enum(['lhe', 'hdrmt']).describe('lhe or hdrmt'),
      radius: z
        .number()
        .int()
        .min(MIN_LHE_RADIUS)
        .max(MAX_LHE_RADIUS)
        .default(DEFAULT_LHE_RADIUS)
        .describe('LHE kernel radius'),
      histogramBins: z
        .enum(['Bit08', 'Bit10', 'Bit12'])
        .default('Bit10')
        .describe('LHE histogram resolution'),
      contrastLimit: z
        .number()
        .min(1.0)
        .max(MAX_LHE_CONTRAST)
        .default(DEFAULT_LHE_CONTRAST)
        .describe('LHE contrast limit'),
      amount: z
        .number()
        .min(MIN_LHE_AMOUNT)
        .max(1.0)
        .default(DEFAULT_LHE_AMOUNT)
        .describe('LHE blend amount'),
      numberOfLayers: z
        .number()
        .int()
        .min(MIN_HDRMT_LAYERS)
        .max(MAX_HDRMT_LAYERS)
        .default(DEFAULT_HDRMT_LAYERS)
        .describe('HDRMT wavelet layers'),
      iterations: z
        .number()
        .int()
        .min(1)
        .max(MAX_HDRMT_ITERATIONS)
        .default(1)
        .describe('HDRMT iterations'),
      invertedIterations: z
        .boolean()
        .default(false)
        .describe('HDRMT inverted iterations (enhances local detail instead of compressing)'),
      toLightness: z.boolean().default(true).describe('HDRMT apply to lightness only'),
      preserveHue: z.boolean().default(true).describe('HDRMT preserve hue'),
    },
    async (params) => {
      try {
        const opCode =
          params.method === 'lhe'
            ? `
              var P = new LocalHistogramEqualization;
              P.radius = ${params.radius};
              P.histogramBins = LocalHistogramEqualization.${params.histogramBins};
              P.slopeLimit = ${params.contrastLimit};
              P.amount = ${params.amount};
              P.circularKernel = true;
              var ok = P.executeOn(v);
              if (ok === false) throw new Error('LocalHistogramEqualization returned false.');
            `
            : `
              var P = new HDRMultiscaleTransform;
              P.numberOfLayers = ${params.numberOfLayers};
              P.numberOfIterations = ${params.iterations};
              P.invertedIterations = ${params.invertedIterations ? 'true' : 'false'};
              P.overdrive = 0;
              P.medianTransform = false;
              P.toLightness = ${params.toLightness ? 'true' : 'false'};
              P.preserveHue = ${params.preserveHue ? 'true' : 'false'};
              P.luminanceMask = true;
              var ok = P.executeOn(v);
              if (ok === false) throw new Error('HDRMultiscaleTransform returned false.');
            `;

        const code = `
          (function() {
            ${pjsrRequireView('v', params.viewId)}
            ${opCode}
            return 'Detail enhancement (' + ${jsStr(params.method)} + ') applied to ' + v.id;
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code, DETAIL_PROCESS_TIMEOUT_MS);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'run_pixelmath',
    'Execute a PixelMath expression on a view or create a new image. Auto-detects RGB color space when expression1/expression2 are supplied and verifies in-place expressions actually modify pixels.',
    {
      expression: z.string().describe('RGB/K (or Red) PixelMath expression'),
      expression1: z.string().optional().describe('Green channel expression'),
      expression2: z.string().optional().describe('Blue channel expression'),
      symbols: z.string().optional().describe('Comma-separated PixelMath symbols declaration'),
      targetViewId: z
        .string()
        .optional()
        .describe('Target view ID (anchor view when createNewImage=true)'),
      createNewImage: z
        .boolean()
        .default(false)
        .describe('Create a new image instead of editing in place'),
      newImageId: z.string().optional().describe('View ID for the new image'),
      newImageColorSpace: z
        .enum(['rgb', 'gray', 'sameAsTarget'])
        .optional()
        .describe('Color space for new image'),
      allowNoChange: z
        .boolean()
        .default(false)
        .describe('Set true if an unchanged result is acceptable'),
    },
    async (params) => {
      try {
        const useSingle = !params.expression1 && !params.expression2;
        const colorSpaceExpr =
          params.newImageColorSpace === 'rgb'
            ? 'PixelMath.RGB'
            : params.newImageColorSpace === 'gray'
              ? 'PixelMath.Gray'
              : params.newImageColorSpace === 'sameAsTarget'
                ? 'PixelMath.SameAsTarget'
                : !useSingle && params.createNewImage
                  ? 'PixelMath.RGB'
                  : 'PixelMath.SameAsTarget';

        const code = `
          (function() {
            var target = null;
            ${
              params.targetViewId
                ? `${pjsrRequireView('anchor', params.targetViewId)} target = anchor;`
                : `if (ImageWindow.windows.length > 0) target = ImageWindow.windows[0].mainView;`
            }
            var P = new PixelMath;
            P.useSingleExpression = ${useSingle ? 'true' : 'false'};
            P.expression = ${jsStr(params.expression)};
            P.expression1 = ${jsStr(params.expression1 || '')};
            P.expression2 = ${jsStr(params.expression2 || '')};
            P.symbols = ${jsStr(params.symbols || '')};
            P.createNewImage = ${params.createNewImage ? 'true' : 'false'};
            ${params.newImageId ? `P.newImageId = ${jsStr(params.newImageId)};` : ''}
            P.newImageColorSpace = ${colorSpaceExpr};
            P.use64BitWorkingImage = true;
            P.truncate = true;

            function sig(view) {
              var img = view.image;
              var out = [];
              for (var c = 0; c < img.numberOfChannels; ++c) {
                img.selectedChannel = c;
                out.push(img.mean());
              }
              img.resetSelections();
              return out;
            }

            var before = (!P.createNewImage && target) ? sig(target) : null;
            var nBefore = ImageWindow.windows.length;
            var ok = target ? P.executeOn(target) : P.executeGlobal();
            if (ok === false) throw new Error('PixelMath returned false.');

            if (P.createNewImage) {
              if (${params.newImageId ? 'true' : 'false'} && ImageWindow.windowById(${jsStr(params.newImageId || '')}).isNull) {
                throw new Error('PixelMath did not create image ' + ${jsStr(params.newImageId || '')});
              }
              if (!${params.newImageId ? 'true' : 'false'} && ImageWindow.windows.length <= nBefore) {
                throw new Error('PixelMath did not create a new image.');
              }
              return 'PixelMath created new image' + (${params.newImageId ? `' ' + ${jsStr(params.newImageId)}` : "''"});
            }

            if (before && target) {
              var after = sig(target);
              var same = before.length === after.length;
              for (var i = 0; same && i < before.length; ++i) {
                if (before[i] !== after[i]) same = false;
              }
              if (same && !${params.allowNoChange ? 'true' : 'false'}) {
                throw new Error('PixelMath completed without changing ' + target.id + '. Check symbols or function names (PixelMath has no pow(); use exp(b*ln(a))).');
              }
            }
            return 'PixelMath executed on ' + (target ? target.id : 'global');
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
