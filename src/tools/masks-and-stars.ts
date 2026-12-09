import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import {
  jsStr,
  pjsrCapabilitiesSnippet,
  pjsrCreateWindowFromImage,
  pjsrRequireView,
  pjsrSafeCloseWindowSnippet,
  pjsrUndoNoSwapExpr,
} from '../pjsr-helpers/builders.js';
import type { PixInsightCapabilities } from '../types.js';
import { errText, getErrorMessage, okText } from './common.js';

const STAR_EXTRACTION_TIMEOUT_MS = 900_000;
const DEFAULT_RANGE_LOW = 0.15;
const DEFAULT_RANGE_FUZZINESS = 0.15;
const DEFAULT_SMOOTHNESS = 12;
const MAX_RANGE_SMOOTHNESS = 100;
const MAX_STARMASK_SMOOTHNESS = 32;
const DEFAULT_STARMASK_NOISE = 0.1;
const MIN_STARMASK_SCALE = 2;
const MAX_STARMASK_SCALE = 10;
const DEFAULT_STARMASK_SCALE = 5;
const MAX_STRUCTURE_GROWTH = 8;
const MAX_BLUR_SIGMA = 50;
const MIN_MASK_GAMMA = 0.2;
const MAX_MASK_GAMMA = 5.0;
const MAX_STAR_STRENGTH = 2;
const DEFAULT_CORE_PROTECTION = 0.35;
const DEFAULT_MAGENTA_SCNR_AMOUNT = 0.85;
const MIN_STAR_SAT_BOOST = -0.5;
const MAX_STAR_SAT_BOOST = 0.5;
const CURVE_MIDPOINT = 0.5;

export async function execCleanStarColor(
  bridge: BridgeClient,
  params: {
    viewId: string;
    scnrAmount?: number;
    protectionMethod?: 'average_neutral' | 'maximum_neutral';
    saturationBoost?: number;
  }
): Promise<string> {
  const amount = params.scnrAmount ?? DEFAULT_MAGENTA_SCNR_AMOUNT;
  const methodConst =
    params.protectionMethod === 'maximum_neutral' ? 'SCNR.MaximumNeutral' : 'SCNR.AverageNeutral';
  const satBoost = params.saturationBoost ?? 0.0;
  const satTargetY = Math.max(0.05, Math.min(0.95, CURVE_MIDPOINT + satBoost * 0.5));
  const satCode =
    satBoost !== 0
      ? `
        var C = new CurvesTransformation;
        C.S = [[0, 0], [${CURVE_MIDPOINT}, ${satTargetY.toFixed(4)}], [1, 1]];
        var okC = C.executeOn(v);
        if (okC === false) throw new Error('CurvesTransformation saturation step returned false.');
      `
      : '';
  const code = `
    (function() {
      ${pjsrRequireView('v', params.viewId)}
      if (!v.image.isColor) {
        throw new Error('clean_star_color requires an RGB color view: ' + v.id);
      }
      var hadMask = v.window.maskEnabled;
      var INV = new Invert;
      // Disable mask around both Invert passes so partial-alpha mask pixels do not fog toward 0.5 gray.
      v.window.maskEnabled = false;
      if (INV.executeOn(v) === false) {
        v.window.maskEnabled = hadMask;
        throw new Error('First Invert returned false.');
      }
      v.window.maskEnabled = hadMask;
      var S = new SCNR;
      S.colorToRemove = SCNR.Green;
      S.amount = ${amount};
      S.protectionMethod = ${methodConst};
      S.preserveLightness = true;
      if (S.executeOn(v) === false) {
        v.window.maskEnabled = false;
        INV.executeOn(v);
        v.window.maskEnabled = hadMask;
        throw new Error('SCNR returned false during magenta cleanup.');
      }
      v.window.maskEnabled = false;
      if (INV.executeOn(v) === false) {
        v.window.maskEnabled = hadMask;
        throw new Error('Second Invert returned false.');
      }
      v.window.maskEnabled = hadMask;
      ${satCode}
      return 'Cleaned magenta star color on ' + v.id + ' (scnrAmount=' + ${amount} + ', satBoost=' + ${satBoost} + ')';
    })();
  `;
  const { consoleOutput } = await bridge.executePjsr(code);

  return consoleOutput;
}

export function registerMaskAndStarTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'create_mask',
    'Create a mask from an open image: luminance (CIE L*), range selection, or native StarMask. Supports optional Gaussian blur, gamma compression (protects galaxy cores during LHE/HDRMT), and inversion. A luminance mask is the raw L* channel: lowLimit, highLimit and fuzziness do not apply, so a stretched sky keeps a weight of about 0.3-0.4. Use maskType "range" for a mask with a zeroed sky.',
    {
      sourceViewId: z.string().describe('Source view ID to derive the mask from'),
      maskType: z.enum(['luminance', 'range', 'starmask']).describe('Type of mask to create'),
      outputViewId: z.string().optional().describe('Desired view ID for the new mask window'),
      lowLimit: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_RANGE_LOW)
        .describe('Lower bound for range mask (default 0.15)'),
      highLimit: z.number().min(0).max(1).default(1.0).describe('Upper bound for range mask'),
      fuzziness: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_RANGE_FUZZINESS)
        .describe('Fuzziness for range mask (default 0.15)'),
      smoothness: z
        .number()
        .min(0)
        .max(MAX_RANGE_SMOOTHNESS)
        .default(DEFAULT_SMOOTHNESS)
        .describe('Smoothness for range mask or StarMask'),
      noiseThreshold: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_STARMASK_NOISE)
        .describe('Noise threshold for StarMask (default 0.1)'),
      scale: z
        .number()
        .int()
        .min(MIN_STARMASK_SCALE)
        .max(MAX_STARMASK_SCALE)
        .default(DEFAULT_STARMASK_SCALE)
        .describe('Wavelet scale for StarMask (default 5)'),
      structureGrowth: z
        .number()
        .int()
        .min(0)
        .max(MAX_STRUCTURE_GROWTH)
        .default(1)
        .describe('Large-scale structure growth for StarMask (default 1)'),
      blurSigma: z
        .number()
        .min(0)
        .max(MAX_BLUR_SIGMA)
        .default(0)
        .describe('Optional Gaussian Convolution blur sigma in pixels (0 = no blur)'),
      maskGamma: z
        .number()
        .min(MIN_MASK_GAMMA)
        .max(MAX_MASK_GAMMA)
        .default(1.0)
        .describe(
          'Optional gamma exponent (e.g. 1.5-2.0 compresses bright cores in luminance masks)'
        ),
      invert: z.boolean().default(false).describe('Invert the generated mask pixels'),
    },
    async (params) => {
      try {
        const targetId = params.outputViewId || `${params.sourceViewId}_${params.maskType}_mask`;

        let createSnippet: string;

        if (params.maskType === 'luminance') {
          createSnippet = `
            var img = src.image;
            var outWin;
            if (img.isColor) {
              var CE = new ChannelExtraction;
              CE.colorSpace = ChannelExtraction.CIELab;
              CE.channels = [[true, ${jsStr(targetId)}], [false, ''], [false, '']];
              CE.sampleFormat = ChannelExtraction.SameAsSource;
              CE.executeOn(src);
              outWin = ImageWindow.windowById(${jsStr(targetId)});
            } else {
              ${pjsrCreateWindowFromImage('outWin', 'img', jsStr(targetId), true)}
              outWin.mainView.beginProcess(${pjsrUndoNoSwapExpr()});
              outWin.mainView.image.assign(img);
              outWin.mainView.endProcess();
              outWin.show();
            }
          `;
        } else if (params.maskType === 'range') {
          createSnippet = `
            var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
            var RS = new RangeSelection;
            RS.lowRange = ${params.lowLimit};
            RS.highRange = ${params.highLimit};
            RS.fuzziness = ${params.fuzziness};
            RS.smoothness = ${params.smoothness};
            RS.toLightness = true;
            RS.screening = false;
            RS.invert = false;
            RS.executeOn(src);
            var outWin = null;
            var afterWs = ImageWindow.windows;
            for (var i = 0; i < afterWs.length; ++i) {
              if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
                outWin = afterWs[i];
                break;
              }
            }
            if (!outWin) throw new Error('RangeSelection did not create a mask window.');
            outWin.mainView.id = ${jsStr(targetId)};
          `;
        } else {
          createSnippet = `
            var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
            var SM = new StarMask;
            SM.noiseThreshold = ${params.noiseThreshold};
            SM.waveletLayers = ${params.scale};
            SM.largeScaleGrowth = ${params.structureGrowth};
            SM.smallScaleGrowth = 1;
            SM.growthCompensation = 2;
            SM.smoothness = ${Math.min(MAX_STARMASK_SMOOTHNESS, Math.round(params.smoothness))};
            SM.binarizeStructures = false;
            SM.structureContours = false;
            SM.invert = false;
            SM.executeOn(src);
            var outWin = null;
            var afterWs = ImageWindow.windows;
            for (var i = 0; i < afterWs.length; ++i) {
              if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
                outWin = afterWs[i];
                break;
              }
            }
            if (!outWin) throw new Error('StarMask did not create a mask window.');
            outWin.mainView.id = ${jsStr(targetId)};
          `;
        }

        const blurCode =
          params.blurSigma > 0
            ? `
              var C = new Convolution;
              C.mode = Convolution.Parametric;
              C.sigma = ${params.blurSigma};
              C.shape = 2;
              C.aspectRatio = 1;
              C.rotationAngle = 0;
              C.executeOn(outWin.mainView);
            `
            : '';

        const gammaCode =
          params.maskGamma !== 1.0
            ? `
              var PM = new PixelMath;
              PM.useSingleExpression = true;
              PM.expression = 'exp(' + ${params.maskGamma} + ' * ln(max(1e-6, $T)))';
              PM.createNewImage = false;
              PM.executeOn(outWin.mainView);
            `
            : '';

        const invertCode = params.invert
          ? `
            var INV = new Invert;
            INV.executeOn(outWin.mainView);
          `
          : '';

        const code = `
          (function() {
            ${pjsrRequireView('src', params.sourceViewId)}
            ${createSnippet}
            ${blurCode}
            ${gammaCode}
            ${invertCode}
            outWin.show();
            return JSON.stringify({
              maskViewId: outWin.mainView.id,
              width: outWin.mainView.image.width,
              height: outWin.mainView.image.height,
              mean: outWin.mainView.image.mean(),
              inverted: ${params.invert ? 'true' : 'false'}
            });
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(`Created ${params.maskType} mask: ${consoleOutput}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'set_mask',
    'Attach, invert, toggle visibility, or remove a mask on a target PixInsight window (validates geometry before attaching).',
    {
      targetViewId: z.string().describe('Target image view ID'),
      action: z
        .enum(['apply', 'remove', 'invert', 'show', 'hide'])
        .describe('Mask action to perform'),
      maskViewId: z.string().optional().describe("Mask view ID (required when action='apply')"),
      inverted: z
        .boolean()
        .default(false)
        .describe("Attach mask inverted (only for action='apply')"),
      visible: z.boolean().default(false).describe('Show red mask overlay after applying'),
    },
    async ({ targetViewId, action, maskViewId, inverted, visible }) => {
      try {
        let opCode: string;

        if (action === 'remove') {
          opCode = `target.window.removeMask();`;
        } else if (action === 'invert') {
          opCode = `target.window.maskInverted = !target.window.maskInverted;`;
        } else if (action === 'show') {
          opCode = `target.window.maskVisible = true;`;
        } else if (action === 'hide') {
          opCode = `target.window.maskVisible = false;`;
        } else {
          if (!maskViewId) {
            return errText("maskViewId is required when action='apply'.");
          }

          opCode = `
            ${pjsrRequireView('mk', maskViewId)}
            if (target.image.width !== mk.image.width || target.image.height !== mk.image.height) {
              throw new Error(
                'Mask geometry mismatch: target is ' + target.image.width + 'x' + target.image.height +
                ' but mask is ' + mk.image.width + 'x' + mk.image.height
              );
            }
            target.window.mask = mk.window;
            target.window.maskInverted = ${inverted ? 'true' : 'false'};
            target.window.maskVisible = ${visible ? 'true' : 'false'};
            target.window.maskEnabled = true;
          `;
        }

        const code = `
          (function() {
            ${pjsrRequireView('target', targetViewId)}
            ${opCode}
            CoreApplication.processEvents();
            var activeMask = (target.window.mask && !target.window.mask.isNull)
              ? target.window.mask.mainView.id : null;
            return JSON.stringify({
              targetViewId: target.id,
              action: ${jsStr(action)},
              activeMask: activeMask,
              maskInverted: target.window.maskInverted,
              maskVisible: target.window.maskVisible
            });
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
    'extract_stars',
    'Extract stars using StarNet2 (if installed) or StarXTerminator (if installed). When neither star-removal plugin is present, automatically creates a native PixInsight StarMask for star-protected processing instead of failing.',
    {
      viewId: z.string().describe('Open view ID to process'),
      mode: z
        .enum(['auto', 'starnet2', 'starxterminator', 'mask_only'])
        .default('auto')
        .describe('auto detects installed plugins and falls back to StarMask'),
      linearData: z
        .boolean()
        .default(false)
        .describe(
          'True if the view is still linear (StarNet2 uses linear=true; SXT uses unscreen=false)'
        ),
      starMaskId: z
        .string()
        .optional()
        .describe('Output ID for extracted stars or fallback StarMask'),
    },
    async ({ viewId, mode, linearData, starMaskId }) => {
      try {
        const { parsed: caps } =
          await bridge.executePjsr<PixInsightCapabilities>(pjsrCapabilitiesSnippet());
        const hasStarNet2 = Boolean(caps?.processes?.StarNet2);
        const hasSxt = Boolean(caps?.processes?.StarXTerminator);

        let chosen: 'starnet2' | 'starxterminator' | 'starmask';

        if (mode === 'mask_only') {
          chosen = 'starmask';
        } else if (mode === 'starnet2') {
          if (!hasStarNet2) {
            return errText(
              "StarNet2 is not installed. Use mode='auto' or mode='mask_only' for native StarMask protection."
            );
          }

          chosen = 'starnet2';
        } else if (mode === 'starxterminator') {
          if (!hasSxt) {
            return errText(
              "StarXTerminator is not installed. Use mode='auto' or mode='mask_only' for native StarMask protection."
            );
          }

          chosen = 'starxterminator';
        } else {
          chosen = hasStarNet2 ? 'starnet2' : hasSxt ? 'starxterminator' : 'starmask';
        }

        const outId = starMaskId || `${viewId}_${chosen === 'starmask' ? 'starmask' : 'stars'}`;

        if (chosen === 'starnet2') {
          const code = `
            (function() {
              ${pjsrRequireView('v', viewId)}
              var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
              var P = new StarNet2;
              P.stride = StarNet2.defStride;
              P.mask = true;
              P.unscreen = ${linearData ? 'false' : 'true'};
              P.linear = ${linearData ? 'true' : 'false'};
              P.upsample = false;
              P.executeOn(v);
              var newWins = [];
              var afterWs = ImageWindow.windows;
              for (var i = 0; i < afterWs.length; ++i) {
                if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
                  newWins.push(afterWs[i]);
                }
              }
              var starsWin = newWins.length > 0 ? newWins[0] : null;
              if (starsWin) starsWin.mainView.id = ${jsStr(outId)};
              // Close any extra auxiliary window (e.g. star_unscreen) left behind by StarNet2.
              for (var k = 1; k < newWins.length; ++k) {
                var extraWin = newWins[k];
                ${pjsrSafeCloseWindowSnippet('extraWin')}
              }
              return JSON.stringify({
                method: 'starnet2',
                starlessViewId: v.id,
                starsViewId: starsWin ? starsWin.mainView.id : null
              });
            })();
          `;
          const { consoleOutput } = await bridge.executePjsr(code, STAR_EXTRACTION_TIMEOUT_MS);

          return okText(consoleOutput);
        }

        if (chosen === 'starxterminator') {
          const code = `
            (function() {
              ${pjsrRequireView('v', viewId)}
              var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
              var P = new StarXTerminator;
              P.stars = true;
              P.unscreen = ${linearData ? 'false' : 'true'};
              P.overlap = 0.20;
              P.executeOn(v);
              var newWins = [];
              var afterWs = ImageWindow.windows;
              for (var i = 0; i < afterWs.length; ++i) {
                if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
                  newWins.push(afterWs[i]);
                }
              }
              var starsWin = newWins.length > 0 ? newWins[0] : null;
              if (starsWin) starsWin.mainView.id = ${jsStr(outId)};
              // Close any extra auxiliary window (e.g. star_unscreen) left behind by StarNet2.
              for (var k = 1; k < newWins.length; ++k) {
                var extraWin = newWins[k];
                ${pjsrSafeCloseWindowSnippet('extraWin')}
              }
              return JSON.stringify({
                method: 'starxterminator',
                starlessViewId: v.id,
                starsViewId: starsWin ? starsWin.mainView.id : null
              });
            })();
          `;
          const { consoleOutput } = await bridge.executePjsr(code, STAR_EXTRACTION_TIMEOUT_MS);

          return okText(consoleOutput);
        }

        const code = `
          (function() {
            ${pjsrRequireView('v', viewId)}
            var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
            var SM = new StarMask;
            SM.noiseThreshold = ${DEFAULT_STARMASK_NOISE};
            SM.waveletLayers = ${DEFAULT_STARMASK_SCALE};
            SM.largeScaleGrowth = 1;
            SM.smallScaleGrowth = 1;
            SM.growthCompensation = 2;
            SM.smoothness = ${DEFAULT_SMOOTHNESS};
            SM.executeOn(v);
            var maskWin = null;
            var afterWs = ImageWindow.windows;
            for (var i = 0; i < afterWs.length; ++i) {
              if (beforeIds.indexOf(afterWs[i].mainView.id) < 0) {
                maskWin = afterWs[i];
                break;
              }
            }
            if (!maskWin) throw new Error('StarMask did not produce a mask window.');
            maskWin.mainView.id = ${jsStr(outId)};
            maskWin.show();
            return JSON.stringify({
              method: ${jsStr(mode === 'mask_only' ? 'starmask_only' : 'starmask_fallback')},
              targetViewId: v.id,
              starMaskViewId: maskWin.mainView.id,
              note: ${jsStr(
                mode === 'mask_only'
                  ? 'Created native StarMask as requested. Apply inverted with set_mask before stretching, curves, or LHE to protect stars.'
                  : 'No star-removal plugin (StarNet2/SXT) is installed. Apply this StarMask inverted with set_mask before stretching, curves, or LHE to protect stars.'
              )}
            });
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
    'blend_stars',
    'Recombine an extracted star layer back onto a starless image using screen blend or luminance-protected screen blend.',
    {
      starlessViewId: z.string().describe('Starless target view ID'),
      starsViewId: z.string().describe('Extracted stars view ID'),
      mode: z
        .enum(['screen', 'protected_screen', 'add'])
        .default('protected_screen')
        .describe('protected_screen attenuates stars slightly over bright cores'),
      strength: z
        .number()
        .min(0)
        .max(MAX_STAR_STRENGTH)
        .default(1.0)
        .describe('Star intensity multiplier (default 1.0)'),
      coreProtection: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_CORE_PROTECTION)
        .describe('Core attenuation strength for protected_screen (0-1)'),
      outputViewId: z
        .string()
        .optional()
        .describe('Create a new view with this ID instead of modifying starlessViewId in place'),
    },
    async ({ starlessViewId, starsViewId, mode, strength, coreProtection, outputViewId }) => {
      try {
        const createNew = Boolean(outputViewId);
        const code = `
          (function() {
            ${pjsrRequireView('base', starlessViewId)}
            ${pjsrRequireView('stars', starsViewId)}
            var sId = base.id;
            var stId = stars.id;
            var expr;
            if (${jsStr(mode)} === 'add') {
              expr = 'min(1, ' + sId + ' + (' + stId + ' * ' + ${strength} + '))';
            } else if (${jsStr(mode)} === 'screen') {
              expr = '~(~' + sId + ' * ~min(1, ' + stId + ' * ' + ${strength} + '))';
            } else {
              var lumExpr = base.image.isColor
                ? '(0.2126 * ' + sId + '[0] + 0.7152 * ' + sId + '[1] + 0.0722 * ' + sId + '[2])'
                : sId;
              expr = '~(~' + sId + ' * ~min(1, ' + stId + ' * ' + ${strength} + ' * (1 - ' + ${coreProtection} + ' * max(0, (' + lumExpr + ' - 0.5) * 2))))';
            }
            var P = new PixelMath;
            P.expression = expr;
            P.useSingleExpression = true;
            P.createNewImage = ${createNew ? 'true' : 'false'};
            ${
              outputViewId
                ? `P.newImageId = ${jsStr(outputViewId)}; P.newImageColorSpace = base.image.isColor ? PixelMath.RGB : PixelMath.Gray;`
                : ''
            }
            var ok = P.executeOn(base);
            if (ok === false) throw new Error('PixelMath star blend returned false.');
            return JSON.stringify({
              outputViewId: ${jsStr(outputViewId || starlessViewId)},
              mode: ${jsStr(mode)},
              strength: ${strength}
            });
          })();
        `;
        const { consoleOutput } = await bridge.executePjsr(code);

        return okText(`Blended stars: ${consoleOutput}`);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'clean_star_color',
    'Remove narrowband SHO magenta halos from an isolated RGB stars view using Invert -> SCNR(Green) -> Invert, with optional saturation tweak.',
    {
      viewId: z.string().describe('Open isolated RGB stars view ID'),
      scnrAmount: z
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_MAGENTA_SCNR_AMOUNT)
        .describe('SCNR strength on inverted image (removes magenta, default 0.85)'),
      protectionMethod: z
        .enum(['average_neutral', 'maximum_neutral'])
        .default('average_neutral')
        .describe('SCNR protection method'),
      saturationBoost: z
        .number()
        .min(MIN_STAR_SAT_BOOST)
        .max(MAX_STAR_SAT_BOOST)
        .default(0.0)
        .describe('Optional star saturation curve boost (-0.5 to +0.5, default 0)'),
    },
    async (params) => {
      try {
        return okText(await execCleanStarColor(bridge, params));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
