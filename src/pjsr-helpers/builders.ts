import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { escapePjsrString, toPjsrPath } from '../bridge/platform.js';

const DEFAULT_STF_SHADOWS_CLIPPING = -2.8;
const DEFAULT_STF_TARGET_BACKGROUND = 0.25;

export const ASTRO_IMAGE_EXTENSIONS = new Set([
  '.xisf',
  '.fits',
  '.fit',
  '.fts',
  '.tif',
  '.tiff',
  '.cr2',
  '.cr3',
  '.nef',
  '.arw',
  '.dng',
  '.raf',
  '.orf',
  '.rw2',
]);

export function jsStr(value: string): string {
  return `'${escapePjsrString(value)}'`;
}

export function jsPath(filePath: string): string {
  return jsStr(toPjsrPath(filePath));
}

export function jsPathArray(paths: string[]): string {
  return `[${paths.map((p) => jsPath(p)).join(', ')}]`;
}

export async function collectAstroFiles(dirPath: string, recursive = false): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const full = join(dirPath, entry.name);

    if (entry.isDirectory() && recursive) {
      const nested = await collectAstroFiles(full, true);
      files.push(...nested);
    } else if (entry.isFile()) {
      if (ASTRO_IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  }

  files.sort((a, b) => a.localeCompare(b));

  return files;
}

/**
 * Resolves a view by ID safely under PixInsight V8, where View.viewById()
 * returns null when missing while ImageWindow.windowById() returns a null-wrapper.
 */
export function pjsrRequireView(varName: string, viewId: string): string {
  const idLit = jsStr(viewId);

  return `
    var ${varName} = View.viewById(${idLit});
    if (!${varName} || ${varName}.isNull) {
      var __w_${varName} = ImageWindow.windowById(${idLit});
      if (__w_${varName} && !__w_${varName}.isNull) {
        ${varName} = __w_${varName}.mainView;
      }
    }
    if (!${varName} || ${varName}.isNull) {
      throw new Error('View not found: ' + ${idLit});
    }
  `;
}

/**
 * Returns a V8-safe UndoFlag expression (UndoFlag.NoSwapFile replaced UndoFlag_NoSwapFile in V8).
 */
export function pjsrUndoNoSwapExpr(): string {
  return "(typeof UndoFlag !== 'undefined' ? UndoFlag.NoSwapFile : 0)";
}

/**
 * Creates an ImageWindow matching a source image using coerced integer dimensions
 * to avoid the PJSR ImageWindow constructor wrapper-property bug.
 */
export function pjsrCreateWindowFromImage(
  winVar: string,
  srcImgVar: string,
  newIdExpr: string,
  monoOverride = false
): string {
  const channelsExpr = monoOverride ? '1' : `Math.round(Number(${srcImgVar}.numberOfChannels))`;
  const colorExpr = monoOverride ? 'false' : `Boolean(${srcImgVar}.isColor)`;

  return `
    var ${winVar} = new ImageWindow(
      Math.round(Number(${srcImgVar}.width)),
      Math.round(Number(${srcImgVar}.height)),
      ${channelsExpr},
      Math.round(Number(${srcImgVar}.bitsPerSample)),
      Boolean(${srcImgVar}.isReal),
      ${colorExpr},
      ${newIdExpr}
    );
  `;
}

/**
 * Copies astrometric WCS metadata and regenerates the solution so SPCC
 * succeeds after PixelMath/cloning in PixInsight 1.9.5+.
 */
export function pjsrCopyAstrometry(dstWinVar: string, srcWinVar: string): string {
  return `
    try {
      if (${srcWinVar}.hasAstrometricSolution) {
        ${dstWinVar}.copyAstrometricSolution(${srcWinVar});
        try { ${dstWinVar}.updateAstrometryMetadata(); } catch (eA1) {}
        try { ${dstWinVar}.regenerateAstrometricSolution(); } catch (eA2) {}
      }
    } catch (eAstro) {}
  `;
}

/**
 * Opens an image file safely under V8: checks File.exists() first so PixInsight
 * never pops a modal dialog that blocks the watcher thread, and closes extra crop_mask windows.
 */
export function pjsrSafeOpenWindow(
  winVar: string,
  filePathExpr: string,
  targetIdExpr?: string
): string {
  return `
    var __fp_${winVar} = ${filePathExpr};
    if (!File.exists(__fp_${winVar})) {
      throw new Error('File not found: ' + __fp_${winVar});
    }
    var __opened_${winVar} = ImageWindow.open(__fp_${winVar});
    if (!__opened_${winVar} || __opened_${winVar}.length === 0) {
      throw new Error('Failed to open image: ' + __fp_${winVar});
    }
    var ${winVar} = __opened_${winVar}[0];
    for (var __oi_${winVar} = 1; __oi_${winVar} < __opened_${winVar}.length; ++__oi_${winVar}) {
      ${pjsrSafeCloseWindowSnippet(`__opened_${winVar}[__oi_${winVar}]`)}
    }
    ${
      targetIdExpr
        ? `
          var __existing_${winVar} = ImageWindow.windowById(${targetIdExpr});
          if (__existing_${winVar} && !__existing_${winVar}.isNull && __existing_${winVar}.mainView.id !== ${winVar}.mainView.id) {
            ${pjsrSafeCloseWindowSnippet(`__existing_${winVar}`)}
          }
          ${winVar}.mainView.id = ${targetIdExpr};
        `
        : ''
    }
    ${winVar}.show();
  `;
}

export function pjsrRequireProcess(processName: string, friendlyHint?: string): string {
  const nameLit = jsStr(processName);
  const hintLit = jsStr(
    friendlyHint ||
      `Process ${processName} is not installed in PixInsight. Run get_capabilities to inspect available processes.`
  );

  return `
    if (typeof eval(${nameLit}) !== 'function') {
      throw new Error(${hintLit});
    }
  `;
}

export function pjsrAutoStfSnippet(
  viewVar: string,
  options: {
    shadowsClipping?: number;
    targetBackground?: number;
    linked?: boolean;
  } = {}
): string {
  const shadowsClipping = options.shadowsClipping ?? DEFAULT_STF_SHADOWS_CLIPPING;
  const targetBackground = options.targetBackground ?? DEFAULT_STF_TARGET_BACKGROUND;
  const linked = options.linked ?? true;

  return `
    (function(__view) {
      function __mtf(m, x) {
        if (x <= 0) return 0;
        if (x >= 1) return 1;
        return ((m - 1) * x) / (((2 * m - 1) * x) - m);
      }
      var __img = __view.image;
      var __n = __img.isColor ? 3 : 1;
      var __c0 = [0, 0, 0];
      var __m = [0.5, 0.5, 0.5];
      var __meds = [];
      var __mads = [];
      for (var __c = 0; __c < __n; ++__c) {
        __img.selectedChannel = __c;
        __meds.push(__img.median());
        __mads.push(__img.MAD() * 1.4826);
      }
      __img.resetSelections();

      if (${linked ? 'true' : 'false'} && __n === 3) {
        var __avgMed = (__meds[0] + __meds[1] + __meds[2]) / 3;
        var __avgMad = (__mads[0] + __mads[1] + __mads[2]) / 3;
        var __clip = Math.max(0, Math.min(1, __avgMed + (${shadowsClipping}) * __avgMad));
        var __mid = __mtf(${targetBackground}, Math.max(1e-6, __avgMed - __clip));
        __c0 = [__clip, __clip, __clip];
        __m = [__mid, __mid, __mid];
      } else {
        for (var __i = 0; __i < __n; ++__i) {
          var __clipI = Math.max(0, Math.min(1, __meds[__i] + (${shadowsClipping}) * __mads[__i]));
          var __midI = __mtf(${targetBackground}, Math.max(1e-6, __meds[__i] - __clipI));
          __c0[__i] = __clipI;
          __m[__i] = __midI;
        }
      }

      var __HT = new HistogramTransformation;
      if (__n === 3) {
        __HT.H = [
          [__c0[0], __m[0], 1.0, 0.0, 1.0],
          [__c0[1], __m[1], 1.0, 0.0, 1.0],
          [__c0[2], __m[2], 1.0, 0.0, 1.0],
          [0.0, 0.5, 1.0, 0.0, 1.0],
          [0.0, 0.5, 1.0, 0.0, 1.0]
        ];
      } else {
        __HT.H = [
          [0.0, 0.5, 1.0, 0.0, 1.0],
          [0.0, 0.5, 1.0, 0.0, 1.0],
          [0.0, 0.5, 1.0, 0.0, 1.0],
          [__c0[0], __m[0], 1.0, 0.0, 1.0],
          [0.0, 0.5, 1.0, 0.0, 1.0]
        ];
      }
      __HT.executeOn(__view);
    })(${viewVar});
  `;
}

export function pjsrCapabilitiesSnippet(): string {
  const processNames = [
    'BlurXTerminator',
    'NoiseXTerminator',
    'StarXTerminator',
    'StarNet2',
    'GraXpert',
    'GradientCorrection',
    'MultiscaleGradientCorrection',
    'AutomaticBackgroundExtractor',
    'DynamicBackgroundExtraction',
    'SpectrophotometricFluxCalibration',
    'SpectrophotometricColorCalibration',
    'PhotometricColorCalibration',
    'BackgroundNeutralization',
    'GeneralizedHyperbolicStretch',
    'HistogramTransformation',
    'ArcsinhStretch',
    'CurvesTransformation',
    'SCNR',
    'PixelMath',
    'LRGBCombination',
    'ChannelCombination',
    'ChannelExtraction',
    'StarMask',
    'RangeSelection',
    'Convolution',
    'LocalHistogramEqualization',
    'HDRMultiscaleTransform',
    'ImageCalibration',
    'CosmeticCorrection',
    'Debayer',
    'SubframeSelector',
    'StarAlignment',
    'LocalNormalization',
    'ImageIntegration',
    'GradientMergeMosaic',
  ];

  const listLiteral = `[${processNames.map((n) => jsStr(n)).join(', ')}]`;

  return `
    (function() {
      var names = ${listLiteral};
      var procs = {};
      for (var i = 0; i < names.length; ++i) {
        var n = names[i];
        var ok = false;
        try { ok = (typeof eval(n) === 'function'); } catch (e) { ok = false; }
        procs[n] = ok;
      }
      var hasSolver = false;
      try { hasSolver = (typeof ImageSolver === 'function'); } catch (e) { hasSolver = false; }
      var hasAstrometricReg = false;
      var hasMosaicByCoords = false;
      try {
        var bases = [
          CoreApplication.baseDirectory + '/src/scripts',
          CoreApplication.baseDirectory + '/../src/scripts'
        ];
        for (var bi = 0; bi < bases.length; ++bi) {
          if (File.exists(bases[bi] + '/AstrometricRegistration/AstrometricRegistrationEngine.js')) {
            hasAstrometricReg = true;
          }
          if (File.exists(bases[bi] + '/MosaicByCoordinates/MosaicByCoordinatesEngine.js')) {
            hasMosaicByCoords = true;
          }
        }
      } catch (eM) {}
      var recStar = procs['StarNet2'] ? 'starnet2' : (procs['StarXTerminator'] ? 'starxterminator' : 'starmask');
      return JSON.stringify({
        pixinsightVersion: CoreApplication.versionMajor + '.' + CoreApplication.versionMinor + '.' + CoreApplication.versionRelease,
        v8Version: (typeof Runtime !== 'undefined' && Runtime.v8Version) ? String(Runtime.v8Version) : 'unknown',
        watcherVersion: (typeof WATCHER_VERSION !== 'undefined') ? String(WATCHER_VERSION) : 'unknown',
        hasImageSolver: hasSolver,
        hasAstrometricRegistration: hasAstrometricReg,
        hasMosaicByCoordinates: hasMosaicByCoords,
        processes: procs,
        recommendedStarWorkflow: recStar,
        recommendedMosaicWorkflow: hasAstrometricReg ? 'astrometric_registration' : 'gradient_merge_mosaic'
      });
    })();
  `;
}

export function pjsrSafeCloseWindowSnippet(winVar: string): string {
  return `
    (function(__w) {
      if (!__w || __w.isNull) return;
      var __tid = __w.mainView.id;
      var __ws = ImageWindow.windows;
      for (var __i = 0; __i < __ws.length; ++__i) {
        try {
          var __mk = __ws[__i].mask;
          if (__mk && !__mk.isNull && __mk.mainView.id === __tid) {
            __ws[__i].removeMask();
          }
        } catch (e) {}
      }
      try { __w.purge(); } catch (e) {}
      try { __w.hide(); } catch (e) {}
      CoreApplication.processEvents();
      __w.forceClose();
      CoreApplication.processEvents();
    })(${winVar});
  `;
}
