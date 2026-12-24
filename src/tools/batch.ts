import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import { clearProgressScope, emitProgress, setProgressScope } from '../bridge/request-context.js';
import {
  jsPath,
  jsStr,
  pjsrCapabilitiesSnippet,
  pjsrCopyAstrometry,
  pjsrSafeCloseWindowSnippet,
  pjsrSafeOpenWindow,
} from '../pjsr-helpers/builders.js';
import type {
  BatchManifest,
  BatchStopStage,
  DataWorkflow,
  PixInsightCapabilities,
  StarMode,
} from '../types.js';
import { errText, getErrorMessage, okJson, okText } from './common.js';
import { renderPreviewImage } from './inspection.js';
import {
  runAlignAndIntegrate,
  runCalibrateFrames,
  runCosmeticCorrection,
  runDebayerFrames,
  runIntegrateCalibrationMaster,
  runMeasureSubframes,
  scanRawDataset,
} from './preprocessing.js';
import { execBxt, execGradientRemoval, execNxt, execStretch } from './processing.js';

const PLANNER_PING_TIMEOUT_MS = 3000;
const LINEAR_PREVIEW_MAX_DIM = 1280;
const FINAL_PREVIEW_MAX_DIM = 1600;
const DEFAULT_SHADOWS_CLIPPING = -2.8;
const LINEAR_PREVIEW_TARGET_BG = 0.22;
const FINAL_STRETCH_TARGET_BG = 0.18;
const FINAL_PREVIEW_TARGET_BG = 0.2;
const DEFAULT_NXT_LINEAR_DENOISE = 0.55;
const DEFAULT_NXT_DETAIL = 0.15;
const DEFAULT_BXT_SHARPEN_STARS = 0.2;
const DEFAULT_BXT_SHARPEN_NONSTELLAR = 0.45;
const BROADBAND_SCNR_AMOUNT = 0.65;
const NARROWBAND_SCNR_AMOUNT = 0.4;
const HA_INJECT_STRENGTH = 0.35;
const HA_BLUE_RATIO = 0.2;
const LRGB_LIGHTNESS_WEIGHT = 0.5;
const LRGB_SATURATION_WEIGHT = 0.5;
const STAR_BLEND_CORE_PROTECTION = 0.35;
const STAR_EXTRACT_TIMEOUT_MS = 900_000;

const BatchConfigSchema = z.object({
  targetName: z
    .string()
    .min(1)
    .describe("Target name used for output filenames (e.g. 'M31', 'NGC7000')"),
  workflow: z.enum(['OSC', 'LRGB', 'HaLRGB', 'SHO', 'HOO']).describe('Camera / filter workflow'),
  outputDir: z
    .string()
    .describe(
      'Absolute output directory for checkpoints, masters, previews, and batch-manifest.json'
    ),
  rawDir: z
    .string()
    .optional()
    .describe('Root directory of raw subframes (auto-scanned when starting from scratch)'),
  masters: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Pre-stacked channel masters keyed by channel (e.g. { OSC: '...' } or { R: '...', G: '...', B: '...', L: '...' })"
    ),
  calibrationMasters: z
    .object({
      bias: z.string().optional(),
      dark: z.string().optional(),
      flats: z.record(z.string(), z.string()).optional(),
    })
    .optional()
    .describe('Optional pre-built master bias/dark/flat paths'),
  stopAfter: z
    .enum(['stack', 'linear', 'stretched'])
    .default('linear')
    .describe('Stop after stacking, linear prep, or full stretched output'),
  starMode: z
    .enum(['auto', 'starnet2', 'starxterminator', 'mask_only'])
    .default('auto')
    .describe('Star handling mode (auto uses StarNet2/SXT if installed, else native StarMask)'),
  bayerPattern: z
    .enum(['Auto', 'RGGB', 'BGGR', 'GBRG', 'GRBG'])
    .default('Auto')
    .describe('Bayer pattern for OSC debayering'),
  narrowbandPalette: z
    .enum(['hubble', 'foraxx'])
    .default('hubble')
    .describe('SHO palette style when workflow=SHO'),
  useCosmeticCorrection: z
    .boolean()
    .default(false)
    .describe('Run CosmeticCorrection after ImageCalibration'),
  subframeApprovalExpression: z
    .string()
    .optional()
    .describe(
      "Optional SubframeSelector filter before stacking (e.g. 'FWHM <= 4.5 && Eccentricity <= 0.6')"
    ),
  pixelScaleArcsec: z
    .number()
    .positive()
    .default(1.0)
    .describe('Image scale in arcsec/px for optional SubframeSelector filtering'),
  gradientMethod: z
    .enum(['gc', 'abe'])
    .default('gc')
    .describe('Gradient removal process during linear prep'),
  bxtSharpen: z
    .boolean()
    .default(true)
    .describe('Run BlurXTerminator sharpen pass after correctOnly (if BXT is installed)'),
  nxtLinearDenoise: z
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_NXT_LINEAR_DENOISE)
    .describe('NoiseXTerminator denoise strength on linear data (0 skips NXT)'),
  resume: z
    .boolean()
    .default(true)
    .describe('Resume from existing batch-manifest.json in outputDir if present'),
});

type BatchConfigInput = z.infer<typeof BatchConfigSchema>;

function manifestPathFor(outputDir: string): string {
  return join(outputDir, 'batch-manifest.json');
}

async function saveManifest(manifest: BatchManifest): Promise<void> {
  manifest.updatedAt = new Date().toISOString();
  await mkdir(manifest.outputDir, { recursive: true });
  await writeFile(manifestPathFor(manifest.outputDir), JSON.stringify(manifest, null, 2), 'utf-8');
}

async function loadManifest(outputDir: string): Promise<BatchManifest | null> {
  const mp = manifestPathFor(outputDir);

  if (!existsSync(mp)) {
    return null;
  }

  const raw = await readFile(mp, 'utf-8');

  return JSON.parse(raw) as BatchManifest;
}

function requiredChannelsForWorkflow(workflow: DataWorkflow): string[] {
  switch (workflow) {
    case 'OSC':
      return ['OSC'];
    case 'LRGB':
      return ['R', 'G', 'B', 'L'];
    case 'HaLRGB':
      return ['R', 'G', 'B', 'L', 'Ha'];
    case 'SHO':
      return ['SII', 'Ha', 'OIII'];
    case 'HOO':
      return ['Ha', 'OIII'];
  }
}

function sanitizeViewName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_]/g, '_');

  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `IMG_${cleaned}`;
}

async function prepSingleMonoChannel(
  bridge: BridgeClient,
  caps: PixInsightCapabilities,
  params: {
    inputPath: string;
    viewId: string;
    outputPath: string;
    gradientMethod: 'gc' | 'abe';
    nxtDenoise: number;
    bxtSharpen: boolean;
  }
): Promise<void> {
  await bridge.executePjsr(`
    (function() {
      ${pjsrSafeOpenWindow('wCh', jsPath(params.inputPath), jsStr(params.viewId))}
      return 'OK';
    })();
  `);

  await execGradientRemoval(bridge, {
    viewId: params.viewId,
    method: params.gradientMethod,
  });

  if (caps.processes.BlurXTerminator) {
    await execBxt(bridge, { viewId: params.viewId, correctOnly: true });
  }

  if (caps.processes.NoiseXTerminator && params.nxtDenoise > 0) {
    await execNxt(bridge, {
      viewId: params.viewId,
      denoise: params.nxtDenoise,
      detail: DEFAULT_NXT_DETAIL,
    });
  }

  if (caps.processes.BlurXTerminator && params.bxtSharpen) {
    await execBxt(bridge, {
      viewId: params.viewId,
      correctOnly: false,
      sharpenStars: DEFAULT_BXT_SHARPEN_STARS,
      sharpenNonstellar: DEFAULT_BXT_SHARPEN_NONSTELLAR,
    });
  }

  await bridge.sendCommand('save_image', '__internal__', {
    viewId: params.viewId,
    filePath: params.outputPath.replace(/\\/g, '/'),
    overwrite: true,
  });

  await bridge.safeCloseView(params.viewId);
}

export function registerBatchTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'plan_batch_pipeline',
    'Dry-run planner for whole-batch processing from raw subframes or stacked masters. Scans files, checks PixInsight capabilities, and returns the exact stage plan and warnings without modifying any images.',
    BatchConfigSchema.shape,
    async (rawInput) => {
      try {
        const cfg = BatchConfigSchema.parse(rawInput);
        const expectedChannels = requiredChannelsForWorkflow(cfg.workflow);
        const warnings: string[] = [];

        let scanSummary = null;

        if (cfg.rawDir) {
          scanSummary = await scanRawDataset(cfg.rawDir, true);
          warnings.push(...scanSummary.warnings);

          for (const ch of expectedChannels) {
            const count = scanSummary.lightsByFilter[ch]?.length ?? 0;

            if (count === 0) {
              warnings.push(
                `Workflow ${cfg.workflow} expects light frames for channel '${ch}', but 0 were detected in ${cfg.rawDir}.`
              );
            }
          }
        } else if (cfg.masters) {
          for (const ch of expectedChannels) {
            const mp = cfg.masters[ch];

            if (!mp) {
              warnings.push(`Missing master path for channel '${ch}'.`);
            } else if (!existsSync(mp)) {
              warnings.push(`Master file not found on disk for '${ch}': ${mp}`);
            }
          }
        } else {
          warnings.push('Provide either rawDir (from scratch) or masters (post-stacking).');
        }

        let capabilities: PixInsightCapabilities | null = null;
        const ping = await bridge.ping(PLANNER_PING_TIMEOUT_MS);

        if (ping.alive) {
          const capRes = await bridge.executePjsr<PixInsightCapabilities>(
            pjsrCapabilitiesSnippet(),
            { useSolverRunner: true }
          );
          capabilities = capRes.parsed ?? null;
        } else {
          warnings.push('PixInsight is currently offline; capabilities could not be probed.');
        }

        const plannedStages: string[] = [];

        if (cfg.rawDir && !cfg.masters) {
          plannedStages.push('master_calibration', 'calibrate');

          if (cfg.useCosmeticCorrection) {
            plannedStages.push('cosmetic');
          }

          if (cfg.workflow === 'OSC') {
            plannedStages.push('debayer');
          }

          if (cfg.subframeApprovalExpression) {
            plannedStages.push('subframe_selection');
          }

          plannedStages.push('align_and_integrate');
        }

        if (cfg.stopAfter === 'linear' || cfg.stopAfter === 'stretched') {
          plannedStages.push('linear_prep');
        }

        if (cfg.stopAfter === 'stretched') {
          plannedStages.push('stretch_and_stars');
        }

        const existingManifest = await loadManifest(cfg.outputDir);

        const plan = {
          targetName: cfg.targetName,
          workflow: cfg.workflow,
          expectedChannels,
          outputDir: cfg.outputDir,
          stopAfter: cfg.stopAfter,
          starMode: cfg.starMode,
          resolvedStarWorkflow:
            cfg.starMode === 'auto'
              ? (capabilities?.recommendedStarWorkflow ?? 'starmask')
              : cfg.starMode === 'mask_only'
                ? 'starmask'
                : cfg.starMode,
          plannedStages,
          hasExistingCheckpoint: Boolean(existingManifest),
          capabilities: capabilities
            ? {
                pixinsightVersion: capabilities.pixinsightVersion,
                hasBXT: Boolean(capabilities.processes.BlurXTerminator),
                hasNXT: Boolean(capabilities.processes.NoiseXTerminator),
                hasStarNet2: Boolean(capabilities.processes.StarNet2),
                hasSXT: Boolean(capabilities.processes.StarXTerminator),
                hasImageSolver: capabilities.hasImageSolver,
              }
            : null,
          dataset: scanSummary
            ? {
                totalFiles: scanSummary.totalFiles,
                lightsByFilter: Object.fromEntries(
                  Object.entries(scanSummary.lightsByFilter).map(([k, v]) => [k, v.length])
                ),
                flatsByFilter: Object.fromEntries(
                  Object.entries(scanSummary.flatsByFilter).map(([k, v]) => [k, v.length])
                ),
                darks: scanSummary.darks.length,
                biases: scanSummary.biases.length,
                detectedBayerPatterns: scanSummary.detectedBayerPatterns,
              }
            : (cfg.masters ?? null),
          warnings,
        };

        return okJson(plan);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'get_batch_status',
    'Read the checkpoint manifest (batch-manifest.json) for a batch job folder to inspect stage progress, saved masters, previews, and warnings.',
    {
      outputDir: z.string().describe('Batch job output directory containing batch-manifest.json'),
    },
    async ({ outputDir }) => {
      try {
        const manifest = await loadManifest(outputDir);

        if (!manifest) {
          return errText(`No batch-manifest.json found in ${outputDir}.`);
        }

        return okJson({ ...manifest });
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'run_batch_pipeline',
    'Execute a checkpointed astrophotography batch pipeline from raw subframes (or pre-stacked masters) through stacking, linear prep, and optional stretching across OSC, LRGB, HaLRGB, SHO, and HOO workflows. Saves batch-manifest.json after every stage so interrupted runs resume cleanly.',
    BatchConfigSchema.shape,
    async (rawInput) => {
      let manifest: BatchManifest | null = null;

      try {
        const cfg: BatchConfigInput = BatchConfigSchema.parse(rawInput);
        await mkdir(cfg.outputDir, { recursive: true });
        await mkdir(join(cfg.outputDir, 'previews'), { recursive: true });

        const capRes = await bridge.executePjsr<PixInsightCapabilities>(pjsrCapabilitiesSnippet(), {
          useSolverRunner: true,
        });
        const caps = capRes.parsed;

        if (!caps) {
          return errText('Could not query PixInsight capabilities.');
        }

        const existing = cfg.resume ? await loadManifest(cfg.outputDir) : null;
        manifest = existing ?? {
          jobId: randomUUID(),
          targetName: cfg.targetName,
          workflow: cfg.workflow,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          outputDir: cfg.outputDir,
          stopAfter: cfg.stopAfter as BatchStopStage,
          starMode: cfg.starMode as StarMode,
          capabilities: caps,
          stages: {},
          calibrationMasters: {
            bias: cfg.calibrationMasters?.bias,
            dark: cfg.calibrationMasters?.dark,
            flats: { ...(cfg.calibrationMasters?.flats ?? {}) },
          },
          channelMasters: { ...(cfg.masters ?? {}) },
          linearFiles: {},
          finalFiles: {},
          previews: [],
          warnings: [],
        };

        manifest.capabilities = caps;
        manifest.stopAfter = cfg.stopAfter as BatchStopStage;
        manifest.starMode = cfg.starMode as StarMode;
        await saveManifest(manifest);

        const activeManifest = manifest;
        const safeTarget = sanitizeViewName(cfg.targetName);
        const isBroadband =
          cfg.workflow === 'OSC' || cfg.workflow === 'LRGB' || cfg.workflow === 'HaLRGB';

        const plannedStages: string[] = [];

        if (cfg.rawDir && Object.keys(activeManifest.channelMasters).length === 0) {
          plannedStages.push('master_calibration', 'calibrate');

          if (cfg.useCosmeticCorrection) {
            plannedStages.push('cosmetic');
          }

          if (cfg.workflow === 'OSC') {
            plannedStages.push('debayer');
          }

          if (cfg.subframeApprovalExpression) {
            plannedStages.push('subframe_selection');
          }

          plannedStages.push('align_and_integrate');
        }

        if (cfg.stopAfter === 'linear' || cfg.stopAfter === 'stretched') {
          plannedStages.push('linear_prep');
        }

        if (cfg.stopAfter === 'stretched') {
          plannedStages.push('stretch_and_stars');
        }

        const totalStages = plannedStages.length;
        let completedStages = plannedStages.filter(
          (stage) => activeManifest.stages[stage]?.status === 'completed'
        ).length;
        setProgressScope(completedStages, totalStages);

        const markStage = async (
          name: string,
          status: 'completed' | 'skipped' | 'failed',
          outputs?: Record<string, unknown>,
          error?: string
        ) => {
          const wasCompleted = activeManifest.stages[name]?.status === 'completed';
          activeManifest.stages[name] = {
            ...(activeManifest.stages[name] ?? {}),
            status,
            completedAt: new Date().toISOString(),
            outputs,
            error,
          };
          await saveManifest(activeManifest);

          if (!wasCompleted && status === 'completed') {
            completedStages++;
            setProgressScope(completedStages, totalStages);
          }

          await emitProgress(completedStages, totalStages, `Stage ${name} ${status}.`);
        };

        // ------------------------------------------------------------------
        // PRE-PROCESSING STAGES (when starting from raw subframes)
        // ------------------------------------------------------------------
        if (cfg.rawDir && Object.keys(activeManifest.channelMasters).length === 0) {
          const scan = await scanRawDataset(cfg.rawDir, true);
          activeManifest.warnings.push(...scan.warnings);

          if (activeManifest.stages.master_calibration?.status !== 'completed') {
            await emitProgress(
              completedStages,
              totalStages,
              'Starting stage master_calibration...'
            );
            const calDir = join(cfg.outputDir, '01_calibration_masters');
            await mkdir(calDir, { recursive: true });

            if (!activeManifest.calibrationMasters.bias && scan.biases.length > 0) {
              if (scan.biases.length === 1) {
                activeManifest.calibrationMasters.bias = scan.biases[0];
              } else {
                const out = join(calDir, 'master_bias.xisf');
                await runIntegrateCalibrationMaster(bridge, {
                  inputFiles: scan.biases,
                  outputPath: out,
                  masterType: 'bias',
                });
                activeManifest.calibrationMasters.bias = out;
              }
            }

            if (!activeManifest.calibrationMasters.dark && scan.darks.length > 0) {
              const primaryLightExp = scan.lightExposuresSec[0];
              const matchedExpKey = primaryLightExp ? `${primaryLightExp}s` : null;
              const matchedDarks =
                matchedExpKey && scan.darksByExposureSec[matchedExpKey]?.length
                  ? scan.darksByExposureSec[matchedExpKey]
                  : scan.darks;

              if (matchedDarks.length === 1) {
                activeManifest.calibrationMasters.dark = matchedDarks[0];
              } else {
                const out = join(calDir, 'master_dark.xisf');
                await runIntegrateCalibrationMaster(bridge, {
                  inputFiles: matchedDarks,
                  outputPath: out,
                  masterType: 'dark',
                });
                activeManifest.calibrationMasters.dark = out;
              }
            }

            for (const [flt, flatFiles] of Object.entries(scan.flatsByFilter)) {
              if (!activeManifest.calibrationMasters.flats[flt] && flatFiles.length > 0) {
                let filesToStack = flatFiles;

                if (activeManifest.calibrationMasters.bias) {
                  const calFlatsDir = join(calDir, `cal_flats_${flt}`);
                  const calRes = await runCalibrateFrames(bridge, {
                    inputFiles: flatFiles,
                    outputDir: calFlatsDir,
                    masterBiasPath: activeManifest.calibrationMasters.bias,
                  });
                  filesToStack = calRes.outputFiles;
                }

                const out = join(calDir, `master_flat_${flt}.xisf`);
                await runIntegrateCalibrationMaster(bridge, {
                  inputFiles: filesToStack,
                  outputPath: out,
                  masterType: 'flat',
                });
                activeManifest.calibrationMasters.flats[flt] = out;
              }
            }

            await markStage('master_calibration', 'completed', {
              calibrationMasters: activeManifest.calibrationMasters,
            });
          }

          const channels = Object.keys(scan.lightsByFilter);

          if (channels.length === 0) {
            throw new Error(`No light frames found in ${cfg.rawDir}.`);
          }

          const workingByChannel: Record<string, string[]> = {};

          if (activeManifest.stages.calibrate?.status !== 'completed') {
            await emitProgress(completedStages, totalStages, 'Starting stage calibrate...');
            for (const ch of channels) {
              const outDir = join(cfg.outputDir, '02_calibrated', ch);
              const calRes = await runCalibrateFrames(bridge, {
                inputFiles: scan.lightsByFilter[ch],
                outputDir: outDir,
                masterBiasPath: activeManifest.calibrationMasters.bias,
                masterDarkPath: activeManifest.calibrationMasters.dark,
                masterFlatPath: activeManifest.calibrationMasters.flats[ch],
              });
              workingByChannel[ch] = calRes.outputFiles;
            }

            await markStage('calibrate', 'completed', { workingByChannel });
          } else {
            Object.assign(
              workingByChannel,
              (activeManifest.stages.calibrate.outputs?.workingByChannel as Record<
                string,
                string[]
              >) ?? {}
            );
          }

          if (cfg.useCosmeticCorrection) {
            if (activeManifest.stages.cosmetic?.status !== 'completed') {
              await emitProgress(completedStages, totalStages, 'Starting stage cosmetic...');
              for (const ch of channels) {
                const outDir = join(cfg.outputDir, '03_cosmetic', ch);
                const ccRes = await runCosmeticCorrection(bridge, {
                  inputFiles: workingByChannel[ch],
                  outputDir: outDir,
                  masterDarkPath: activeManifest.calibrationMasters.dark,
                  cfa: cfg.workflow === 'OSC',
                });
                workingByChannel[ch] = ccRes.outputFiles;
              }

              await markStage('cosmetic', 'completed', { workingByChannel });
            } else {
              Object.assign(
                workingByChannel,
                (activeManifest.stages.cosmetic.outputs?.workingByChannel as Record<
                  string,
                  string[]
                >) ?? {}
              );
            }
          }

          if (cfg.workflow === 'OSC') {
            if (activeManifest.stages.debayer?.status !== 'completed') {
              await emitProgress(completedStages, totalStages, 'Starting stage debayer...');
              for (const ch of channels) {
                const outDir = join(cfg.outputDir, '04_debayered', ch);
                const dbRes = await runDebayerFrames(bridge, {
                  inputFiles: workingByChannel[ch],
                  outputDir: outDir,
                  bayerPattern: cfg.bayerPattern,
                });
                workingByChannel[ch] = dbRes.outputFiles;
              }

              await markStage('debayer', 'completed', { workingByChannel });
            } else {
              Object.assign(
                workingByChannel,
                (activeManifest.stages.debayer.outputs?.workingByChannel as Record<
                  string,
                  string[]
                >) ?? {}
              );
            }
          }

          if (cfg.subframeApprovalExpression) {
            if (activeManifest.stages.subframe_selection?.status !== 'completed') {
              await emitProgress(
                completedStages,
                totalStages,
                'Starting stage subframe_selection...'
              );
              for (const ch of channels) {
                const outDir = join(cfg.outputDir, '04b_approved', ch);
                const sfRes = await runMeasureSubframes(bridge, {
                  inputFiles: workingByChannel[ch],
                  pixelScaleArcsec: cfg.pixelScaleArcsec,
                  approvalExpression: cfg.subframeApprovalExpression,
                  approvedOutputDir: outDir,
                });

                if (sfRes.approvedFiles.length === 0) {
                  activeManifest.warnings.push(
                    `SubframeSelector rejected all frames for channel '${ch}'; keeping unrejected frames.`
                  );
                } else {
                  workingByChannel[ch] = sfRes.approvedFiles;
                }
              }

              await markStage('subframe_selection', 'completed', { workingByChannel });
            } else {
              Object.assign(
                workingByChannel,
                (activeManifest.stages.subframe_selection.outputs?.workingByChannel as Record<
                  string,
                  string[]
                >) ?? {}
              );
            }
          }

          if (activeManifest.stages.align_and_integrate?.status !== 'completed') {
            await emitProgress(
              completedStages,
              totalStages,
              'Starting stage align_and_integrate...'
            );
            const mastersDir = join(cfg.outputDir, '05_masters');
            await mkdir(mastersDir, { recursive: true });
            const preferredRefOrder = ['L', 'Ha', 'R', 'OSC', channels[0]];
            let sharedRef = '';

            for (const key of preferredRefOrder) {
              if (workingByChannel[key]?.length) {
                sharedRef = workingByChannel[key][0];
                break;
              }
            }

            const stackPreviews: string[] = [];

            for (const ch of channels) {
              const alignedDir = join(cfg.outputDir, '05_aligned', ch);
              const masterPath = join(mastersDir, `${safeTarget}_master_${ch}.xisf`);
              await runAlignAndIntegrate(bridge, {
                inputFiles: workingByChannel[ch],
                alignedDir,
                masterOutputPath: masterPath,
                referenceFile: sharedRef,
              });
              activeManifest.channelMasters[ch] = masterPath;

              // Export a quick stretched preview of every stacked master for inspection.
              const tmpId = `__stack_prev_${sanitizeViewName(ch)}`;
              await bridge.executePjsr(`
                (function() {
                  ${pjsrSafeOpenWindow('wM', jsPath(masterPath), jsStr(tmpId))}
                  return 'OK';
                })();
              `);
              const previewPath = join(
                cfg.outputDir,
                'previews',
                `${safeTarget}_05_stack_${ch}.jpg`
              );
              await renderPreviewImage(bridge, {
                viewId: tmpId,
                autoStretch: true,
                linkedStretch: false,
                shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
                targetBackground: LINEAR_PREVIEW_TARGET_BG,
                region: 'full',
                maxDimension: LINEAR_PREVIEW_MAX_DIM,
                format: 'jpg',
                outputPath: previewPath,
              });
              await bridge.safeCloseView(tmpId);
              stackPreviews.push(previewPath);
              activeManifest.previews.push(previewPath);
            }

            await markStage('align_and_integrate', 'completed', {
              sharedRef,
              channelMasters: activeManifest.channelMasters,
              stackPreviews,
            });
          }
        }

        if (cfg.stopAfter === 'stack') {
          return okText(
            `Batch pipeline stopped after stacking (checkpoint saved).\n${JSON.stringify(activeManifest, null, 2)}`
          );
        }

        // ------------------------------------------------------------------
        // STAGE 6: LINEAR PREP (Broadband & Narrowband)
        // ------------------------------------------------------------------
        const linearDir = join(cfg.outputDir, '06_linear');
        await mkdir(linearDir, { recursive: true });
        const masters = activeManifest.channelMasters;

        if (activeManifest.stages.linear_prep?.status !== 'completed') {
          await emitProgress(completedStages, totalStages, 'Starting stage linear_prep...');
          if (isBroadband) {
            const rgbLinearPath = join(linearDir, `${safeTarget}_RGB_linear.xisf`);
            const primaryViewId = `${safeTarget}_RGB_linear`;

            if (cfg.workflow === 'OSC') {
              const srcPath = masters.OSC || Object.values(masters)[0];

              if (!srcPath) {
                throw new Error('No OSC master path available for linear prep.');
              }

              await bridge.executePjsr(`
                (function() {
                  ${pjsrSafeOpenWindow('wOsc', jsPath(srcPath), jsStr(primaryViewId))}
                  return 'OK';
                })();
              `);
            } else {
              if (!masters.R || !masters.G || !masters.B) {
                throw new Error('LRGB/HaLRGB linear prep requires R, G, and B channel masters.');
              }

              // Per-channel linear gradient removal avoids color casts across RGB filters.
              for (const [chKey, chPath] of [
                ['R', masters.R],
                ['G', masters.G],
                ['B', masters.B],
              ] as const) {
                const tmpChId = `__batch_${chKey}`;
                await bridge.executePjsr(`
                  (function() {
                    ${pjsrSafeOpenWindow('wCh', jsPath(chPath), jsStr(tmpChId))}
                    return 'OK';
                  })();
                `);
                await execGradientRemoval(bridge, {
                  viewId: tmpChId,
                  method: cfg.gradientMethod,
                });
              }

              await bridge.executePjsr(`
                (function() {
                  var wR = ImageWindow.windowById('__batch_R');
                  var wG = ImageWindow.windowById('__batch_G');
                  var wB = ImageWindow.windowById('__batch_B');
                  var P = new PixelMath;
                  P.useSingleExpression = false;
                  P.expression = '__batch_R';
                  P.expression1 = '__batch_G';
                  P.expression2 = '__batch_B';
                  P.createNewImage = true;
                  P.newImageId = ${jsStr(primaryViewId)};
                  P.newImageColorSpace = PixelMath.RGB;
                  P.executeOn(wR.mainView);
                  var dstW = ImageWindow.windowById(${jsStr(primaryViewId)});
                  ${pjsrCopyAstrometry('dstW', 'wR')}
                  ${pjsrSafeCloseWindowSnippet('wR')}
                  ${pjsrSafeCloseWindowSnippet('wG')}
                  ${pjsrSafeCloseWindowSnippet('wB')}
                  return 'OK';
                })();
              `);
            }

            if (cfg.workflow === 'OSC') {
              await execGradientRemoval(bridge, {
                viewId: primaryViewId,
                method: cfg.gradientMethod,
              });
            }

            if (caps.processes.BlurXTerminator) {
              await execBxt(bridge, { viewId: primaryViewId, correctOnly: true });
            }

            const calNote = await bridge.executePjsr(`
              (function() {
                var w = ImageWindow.windowById(${jsStr(primaryViewId)});
                if (w.hasAstrometricSolution && typeof SpectrophotometricColorCalibration === 'function') {
                  var P = new SpectrophotometricColorCalibration;
                  P.whiteReferenceName = 'Average Spiral Galaxy';
                  P.backgroundNeutralization = true;
                  var ok = P.executeOn(w.mainView);
                  if (ok === false) {
                    try { w.updateAstrometryMetadata(); w.regenerateAstrometricSolution(); } catch (eR) {}
                    ok = P.executeOn(w.mainView);
                  }
                  if (ok !== false) return 'SPCC';
                }
                var BN = new BackgroundNeutralization;
                BN.upperLimit = 0.1;
                BN.executeOn(w.mainView);
                return 'BackgroundNeutralization (no WCS or SPCC fallback)';
              })();
            `);

            if (calNote.consoleOutput.includes('fallback')) {
              activeManifest.warnings.push(
                'Used BackgroundNeutralization instead of SPCC (no WCS solution or SPCC failed).'
              );
            }

            if (caps.processes.NoiseXTerminator && cfg.nxtLinearDenoise > 0) {
              await execNxt(bridge, {
                viewId: primaryViewId,
                denoise: cfg.nxtLinearDenoise,
                detail: DEFAULT_NXT_DETAIL,
              });
            }

            if (caps.processes.BlurXTerminator && cfg.bxtSharpen) {
              await execBxt(bridge, {
                viewId: primaryViewId,
                correctOnly: false,
                sharpenStars: DEFAULT_BXT_SHARPEN_STARS,
                sharpenNonstellar: DEFAULT_BXT_SHARPEN_NONSTELLAR,
              });
            }

            await bridge.sendCommand('save_image', '__internal__', {
              viewId: primaryViewId,
              filePath: rgbLinearPath.replace(/\\/g, '/'),
              overwrite: true,
            });
            activeManifest.linearFiles.RGB = rgbLinearPath;

            const prevPath = join(
              cfg.outputDir,
              'previews',
              `${safeTarget}_06_linear_RGB_preview.jpg`
            );
            await renderPreviewImage(bridge, {
              viewId: primaryViewId,
              autoStretch: true,
              linkedStretch: true,
              shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
              targetBackground: LINEAR_PREVIEW_TARGET_BG,
              region: 'full',
              maxDimension: LINEAR_PREVIEW_MAX_DIM,
              format: 'jpg',
              outputPath: prevPath,
            });
            activeManifest.previews.push(prevPath);
            await bridge.safeCloseView(primaryViewId);

            // Prep L channel for LRGB / HaLRGB
            if ((cfg.workflow === 'LRGB' || cfg.workflow === 'HaLRGB') && masters.L) {
              const lLinearPath = join(linearDir, `${safeTarget}_L_linear.xisf`);
              await prepSingleMonoChannel(bridge, caps, {
                inputPath: masters.L,
                viewId: `${safeTarget}_L_linear`,
                outputPath: lLinearPath,
                gradientMethod: cfg.gradientMethod,
                nxtDenoise: cfg.nxtLinearDenoise,
                bxtSharpen: cfg.bxtSharpen,
              });
              activeManifest.linearFiles.L = lLinearPath;
            }

            // Prep Ha channel for HaLRGB
            if (cfg.workflow === 'HaLRGB' && (masters.Ha || masters.H)) {
              const haSrc = masters.Ha || masters.H;
              const haLinearPath = join(linearDir, `${safeTarget}_Ha_linear.xisf`);
              await prepSingleMonoChannel(bridge, caps, {
                inputPath: haSrc,
                viewId: `${safeTarget}_Ha_linear`,
                outputPath: haLinearPath,
                gradientMethod: cfg.gradientMethod,
                nxtDenoise: cfg.nxtLinearDenoise,
                bxtSharpen: cfg.bxtSharpen,
              });
              activeManifest.linearFiles.Ha = haLinearPath;
            }
          } else {
            // Narrowband SHO / HOO: prep each mono channel individually before unlinked stretch.
            const nbChannels: Array<{ key: string; path: string }> = [];
            const hPath = masters.Ha || masters.H;
            const oPath = masters.OIII || masters.O;
            const sPath = masters.SII || masters.S;

            if (!hPath || !oPath) {
              throw new Error(`${cfg.workflow} linear prep requires Ha and OIII masters.`);
            }

            if (cfg.workflow === 'SHO') {
              if (!sPath) {
                throw new Error('SHO linear prep requires SII master.');
              }

              nbChannels.push({ key: 'SII', path: sPath });
            }

            nbChannels.push({ key: 'Ha', path: hPath }, { key: 'OIII', path: oPath });

            for (const ch of nbChannels) {
              const outPath = join(linearDir, `${safeTarget}_${ch.key}_linear.xisf`);
              await prepSingleMonoChannel(bridge, caps, {
                inputPath: ch.path,
                viewId: `${safeTarget}_${ch.key}_linear`,
                outputPath: outPath,
                gradientMethod: cfg.gradientMethod,
                nxtDenoise: cfg.nxtLinearDenoise,
                bxtSharpen: cfg.bxtSharpen,
              });
              activeManifest.linearFiles[ch.key] = outPath;
            }
          }

          await markStage('linear_prep', 'completed', {
            linearFiles: activeManifest.linearFiles,
          });
        }

        if (cfg.stopAfter === 'linear') {
          return okText(
            `Batch pipeline completed through linear prep (ready for step-by-step interactive assist).\n${JSON.stringify(activeManifest, null, 2)}`
          );
        }

        // ------------------------------------------------------------------
        // STAGE 7: STRETCH + CHANNEL COMBINATION + STAR WORKFLOW + EXPORT
        // ------------------------------------------------------------------
        const finalDir = join(cfg.outputDir, '07_final');
        await mkdir(finalDir, { recursive: true });
        const finalXisf = join(finalDir, `${safeTarget}_final.xisf`);
        const finalPng = join(finalDir, `${safeTarget}_final.png`);
        const finalJpg = join(finalDir, `${safeTarget}_final.jpg`);

        if (activeManifest.stages.stretch_and_stars?.status !== 'completed') {
          await emitProgress(completedStages, totalStages, 'Starting stage stretch_and_stars...');
          const workId = `${safeTarget}_stretched`;

          if (isBroadband) {
            const rgbLinearPath = activeManifest.linearFiles.RGB;

            if (!rgbLinearPath) {
              throw new Error('Missing RGB linear checkpoint for stretch stage.');
            }

            await bridge.executePjsr(`
              (function() {
                ${pjsrSafeOpenWindow('wRgb', jsPath(rgbLinearPath), jsStr(workId))}
                return 'OK';
              })();
            `);

            await execStretch(bridge, {
              viewId: workId,
              method: 'auto_stf',
              linked: true,
              shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
              targetBackground: FINAL_STRETCH_TARGET_BG,
            });

            // Stretch and combine Luminance for LRGB / HaLRGB
            if (activeManifest.linearFiles.L) {
              const lId = `${safeTarget}_L_stretched`;
              await bridge.executePjsr(`
                (function() {
                  ${pjsrSafeOpenWindow('wL', jsPath(activeManifest.linearFiles.L), jsStr(lId))}
                  return 'OK';
                })();
              `);
              await execStretch(bridge, {
                viewId: lId,
                method: 'auto_stf',
                linked: false,
                shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
                targetBackground: FINAL_STRETCH_TARGET_BG,
              });
              await bridge.executePjsr(`
                (function() {
                  var rgbV = ImageWindow.windowById(${jsStr(workId)}).mainView;
                  var P = new LRGBCombination;
                  P.channels = [
                    [false, '', 1.0],
                    [false, '', 1.0],
                    [false, '', 1.0],
                    [true, ${jsStr(lId)}, 1.0]
                  ];
                  P.mL = ${LRGB_LIGHTNESS_WEIGHT};
                  P.mc = ${LRGB_SATURATION_WEIGHT};
                  P.noiseReduction = true;
                  P.inheritAstrometricSolution = true;
                  P.executeOn(rgbV);
                  return 'OK';
                })();
              `);
              await bridge.safeCloseView(lId);
            }

            // Stretch and blend Ha into Red for HaLRGB
            if (activeManifest.linearFiles.Ha) {
              const haId = `${safeTarget}_Ha_stretched`;
              await bridge.executePjsr(`
                (function() {
                  ${pjsrSafeOpenWindow('wHa', jsPath(activeManifest.linearFiles.Ha), jsStr(haId))}
                  return 'OK';
                })();
              `);
              await execStretch(bridge, {
                viewId: haId,
                method: 'auto_stf',
                linked: false,
                shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
                targetBackground: FINAL_STRETCH_TARGET_BG,
              });
              await bridge.executePjsr(`
                (function() {
                  var rgbV = ImageWindow.windowById(${jsStr(workId)}).mainView;
                  var P = new PixelMath;
                  P.useSingleExpression = false;
                  P.expression = 'min(1, $T[0] + ' + ${HA_INJECT_STRENGTH} + ' * max(0, ' + ${jsStr(haId)} + ' - med(' + ${jsStr(haId)} + ')))';
                  P.expression1 = '$T[1]';
                  P.expression2 = 'min(1, $T[2] + ' + (${HA_INJECT_STRENGTH} * ${HA_BLUE_RATIO}) + ' * max(0, ' + ${jsStr(haId)} + ' - med(' + ${jsStr(haId)} + ')))';
                  P.createNewImage = false;
                  P.executeOn(rgbV);
                  return 'OK';
                })();
              `);
              await bridge.safeCloseView(haId);
            }
          } else {
            // Narrowband SHO / HOO: unlinked per-channel stretch, then palette combine.
            const stretchedIds: Record<string, string> = {};

            for (const [chKey, chLinearPath] of Object.entries(activeManifest.linearFiles)) {
              const chViewId = `${safeTarget}_${chKey}_stretched`;
              await bridge.executePjsr(`
                (function() {
                  ${pjsrSafeOpenWindow('wNb', jsPath(chLinearPath), jsStr(chViewId))}
                  return 'OK';
                })();
              `);
              await execStretch(bridge, {
                viewId: chViewId,
                method: 'auto_stf',
                linked: false,
                shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
                targetBackground: FINAL_STRETCH_TARGET_BG,
              });
              stretchedIds[chKey] = chViewId;
            }

            const h = stretchedIds.Ha;
            const o = stretchedIds.OIII;
            const s = stretchedIds.SII;

            const rExpr =
              cfg.workflow === 'SHO'
                ? cfg.narrowbandPalette === 'foraxx'
                  ? `(${o}^~${o})*${s} + ~(${o}^~${o})*${h}`
                  : s
                : h;
            const gExpr =
              cfg.workflow === 'SHO'
                ? cfg.narrowbandPalette === 'foraxx'
                  ? `((${o}*${h})^~(${o}*${h}))*${h} + ~((${o}*${h})^~(${o}*${h}))*${o}`
                  : h
                : `0.15 * ${h} + 0.85 * ${o}`;
            const bExpr = o;

            await bridge.executePjsr(`
              (function() {
                var anchor = ImageWindow.windowById(${jsStr(h)}).mainView;
                var P = new PixelMath;
                P.useSingleExpression = false;
                P.expression = ${jsStr(rExpr)};
                P.expression1 = ${jsStr(gExpr)};
                P.expression2 = ${jsStr(bExpr)};
                P.createNewImage = true;
                P.newImageId = ${jsStr(workId)};
                P.newImageColorSpace = PixelMath.RGB;
                P.executeOn(anchor);
                return 'OK';
              })();
            `);

            for (const chViewId of Object.values(stretchedIds)) {
              await bridge.safeCloseView(chViewId);
            }
          }

          // Mild SCNR green reduction
          await bridge.executePjsr(`
            (function() {
              var v = ImageWindow.windowById(${jsStr(workId)}).mainView;
              var P = new SCNR;
              P.colorToRemove = SCNR.Green;
              P.amount = ${isBroadband ? BROADBAND_SCNR_AMOUNT : NARROWBAND_SCNR_AMOUNT};
              P.protectionMethod = SCNR.AverageNeutral;
              P.preserveLightness = true;
              P.executeOn(v);
              return 'OK';
            })();
          `);

          // Star handling: StarNet2 / SXT extraction + protected blend, or native StarMask fallback.
          const activeStarWorkflow =
            cfg.starMode === 'auto'
              ? caps.recommendedStarWorkflow
              : cfg.starMode === 'mask_only'
                ? 'starmask'
                : cfg.starMode;

          let starNote = '';

          if (activeStarWorkflow === 'starnet2' && caps.processes.StarNet2) {
            const starsId = `${safeTarget}_stars`;
            const starsPath = join(finalDir, `${starsId}.xisf`);
            const starlessPath = join(finalDir, `${safeTarget}_starless.xisf`);

            await bridge.executePjsr(
              `
              (function() {
                var v = ImageWindow.windowById(${jsStr(workId)}).mainView;
                var before = ImageWindow.windows.map(function(w) { return w.mainView.id; });
                var P = new StarNet2;
                P.stride = StarNet2.defStride;
                P.mask = true;
                P.unscreen = true;
                P.linear = false;
                P.upsample = false;
                P.executeOn(v);
                var ws = ImageWindow.windows;
                for (var i = 0; i < ws.length; ++i) {
                  if (before.indexOf(ws[i].mainView.id) < 0) {
                    ws[i].mainView.id = ${jsStr(starsId)};
                    ws[i].saveAs(${jsPath(starsPath)}, false, false, false, false);
                    break;
                  }
                }
                v.window.saveAs(${jsPath(starlessPath)}, false, false, false, false);
                var PM = new PixelMath;
                PM.useSingleExpression = true;
                PM.expression = '~(~$T * ~min(1, ' + ${jsStr(starsId)} + ' * (1 - ' + ${STAR_BLEND_CORE_PROTECTION} + ' * max(0, (cieL($T) - 0.5) * 2))))';
                PM.createNewImage = false;
                PM.executeOn(v);
                return 'OK';
              })();
              `,
              STAR_EXTRACT_TIMEOUT_MS
            );

            activeManifest.finalFiles.starless = starlessPath;
            activeManifest.finalFiles.stars = starsPath;
            starNote =
              'Extracted stars with StarNet2, saved starless + stars layers, and reblended with core protection.';
          } else if (activeStarWorkflow === 'starxterminator' && caps.processes.StarXTerminator) {
            const starsId = `${safeTarget}_stars`;
            const starsPath = join(finalDir, `${starsId}.xisf`);
            const starlessPath = join(finalDir, `${safeTarget}_starless.xisf`);

            await bridge.executePjsr(
              `
              (function() {
                var v = ImageWindow.windowById(${jsStr(workId)}).mainView;
                var before = ImageWindow.windows.map(function(w) { return w.mainView.id; });
                var P = new StarXTerminator;
                P.stars = true;
                P.unscreen = true;
                P.overlap = 0.20;
                P.executeOn(v);
                var ws = ImageWindow.windows;
                for (var i = 0; i < ws.length; ++i) {
                  if (before.indexOf(ws[i].mainView.id) < 0) {
                    ws[i].mainView.id = ${jsStr(starsId)};
                    ws[i].saveAs(${jsPath(starsPath)}, false, false, false, false);
                    break;
                  }
                }
                v.window.saveAs(${jsPath(starlessPath)}, false, false, false, false);
                var PM = new PixelMath;
                PM.useSingleExpression = true;
                PM.expression = '~(~$T * ~min(1, ' + ${jsStr(starsId)} + ' * (1 - ' + ${STAR_BLEND_CORE_PROTECTION} + ' * max(0, (cieL($T) - 0.5) * 2))))';
                PM.createNewImage = false;
                PM.executeOn(v);
                return 'OK';
              })();
              `,
              STAR_EXTRACT_TIMEOUT_MS
            );

            activeManifest.finalFiles.starless = starlessPath;
            activeManifest.finalFiles.stars = starsPath;
            starNote =
              'Extracted stars with StarXTerminator, saved starless + stars layers, and reblended with core protection.';
          } else {
            const maskId = `${safeTarget}_starmask`;
            const maskPath = join(finalDir, `${maskId}.xisf`);

            await bridge.executePjsr(`
              (function() {
                var v = ImageWindow.windowById(${jsStr(workId)}).mainView;
                var before = ImageWindow.windows.map(function(w) { return w.mainView.id; });
                var SM = new StarMask;
                SM.noiseThreshold = 0.1;
                SM.waveletLayers = 5;
                SM.largeScaleGrowth = 1;
                SM.smallScaleGrowth = 1;
                SM.growthCompensation = 2;
                SM.smoothness = 12;
                SM.executeOn(v);
                var ws = ImageWindow.windows;
                for (var i = 0; i < ws.length; ++i) {
                  if (before.indexOf(ws[i].mainView.id) < 0) {
                    ws[i].mainView.id = ${jsStr(maskId)};
                    ws[i].saveAs(${jsPath(maskPath)}, false, false, false, false);
                    ws[i].show();
                    break;
                  }
                }
                return 'OK';
              })();
            `);

            activeManifest.finalFiles.starMask = maskPath;
            starNote = `Saved native StarMask (${maskPath}) for star-protected interactive refinement.`;
          }

          await bridge.sendCommand('save_image', '__internal__', {
            viewId: workId,
            filePath: finalXisf.replace(/\\/g, '/'),
            overwrite: true,
            formatHints: 'compression-codec zstd+sh',
          });

          await bridge.sendCommand('save_image', '__internal__', {
            viewId: workId,
            filePath: finalPng.replace(/\\/g, '/'),
            overwrite: true,
          });

          await renderPreviewImage(bridge, {
            viewId: workId,
            autoStretch: false,
            linkedStretch: true,
            shadowsClipping: DEFAULT_SHADOWS_CLIPPING,
            targetBackground: FINAL_PREVIEW_TARGET_BG,
            region: 'full',
            maxDimension: FINAL_PREVIEW_MAX_DIM,
            format: 'jpg',
            outputPath: finalJpg,
          });

          activeManifest.finalFiles.xisf = finalXisf;
          activeManifest.finalFiles.png = finalPng;
          activeManifest.finalFiles.jpg = finalJpg;
          activeManifest.previews.push(finalJpg);

          await markStage('stretch_and_stars', 'completed', {
            finalXisf,
            finalPng,
            finalJpg,
            starWorkflow: activeStarWorkflow,
            starNote,
          });
        }

        return okText(`Batch pipeline completed.\n${JSON.stringify(activeManifest, null, 2)}`);
      } catch (err) {
        if (manifest) {
          manifest.warnings.push(`Run failed: ${getErrorMessage(err)}`);
          await saveManifest(manifest).catch(() => {});
        }

        return errText(getErrorMessage(err));
      } finally {
        clearProgressScope();
      }
    }
  );
}
