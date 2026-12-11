import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { dirname, relative, sep } from 'node:path';
import { z } from 'zod';

import type { BridgeClient } from '../bridge/client.js';
import { angularSeparationDeg, checkMarsCoverage } from '../bridge/pixinsight-settings.js';
import { toPjsrPath } from '../bridge/platform.js';
import {
  collectAstroFiles,
  jsPath,
  jsStr,
  pjsrRequireProcess,
  pjsrSafeCloseWindowSnippet,
  pjsrSafeOpenWindow,
} from '../pjsr-helpers/builders.js';
import { scanAstroFrame } from '../pjsr-helpers/fits-scanner.js';
import type { MarsCoverageResult, ScannedFrame } from '../types.js';
import { errText, getErrorMessage, okText } from './common.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const ARCSEC_PER_RAD = 206_264.806;
const ARCMIN_PER_DEG = 60;
const ARCSEC_PER_DEG = 3600;
const HALF_CIRCLE_DEG = 180;
const FULL_CIRCLE_DEG = 360;
const DEFAULT_TOP_CANDIDATES = 5;
const LARGE_SCATTER_ARCMIN_THRESHOLD = 2.5;
const MIN_OVERLAP_PCT_WARNING = 10;
const MIN_OVERLAP_PX_WARNING = 250;
const MAX_ROTATION_SPREAD_DEG_WARNING = 5;
const SAFE_CROP_FRACTION_OF_OVERLAP = 0.25;
const MIN_CONNECTED_OVERLAP_PCT = 1.0;
const EDGE_SEAM_LENGTH_FRACTION = 0.4;
const SPATIAL_CLUSTER_FOV_FRACTION = 0.35;
const DEFAULT_CLUSTER_RADIUS_DEG = 0.5;
const SOLVE_COMPOSITION_TIMEOUT_MS = 600_000;
const STITCH_MOSAIC_TIMEOUT_MS = 1_800_000;
const DEFAULT_SATURATION_THRESHOLD = 0.7;
const DEFAULT_GMM_SHRINK_RADIUS = 1;
const DEFAULT_GMM_FEATHER_RADIUS = 20;
const DEFAULT_GMM_BLACK_POINT = 0;
const ROUND_TWO_DECIMALS = 100;
const ROUND_FOUR_DECIMALS = 10_000;
const PERCENT_SCALE = 100;
const REFERENCE_FILTER_PRIORITY = ['Ha', 'L', 'OSC', 'R', 'OIII', 'G', 'B', 'SII'];
const CALIBRATION_FOLDER_PATTERN =
  /^(lights?|flats?|darks?|bias(es)?|darkflats?|flatdarks?|ha|oiii|o3|sii|s2|l|r|g|b|rgb|osc)$/i;
const PANEL_FOLDER_PATTERN = /^(panel|pane|tile|field|mosaic|p)[_\-\s]*[a-z0-9]+$/i;

export interface Point2D {
  x: number;
  y: number;
}

export interface SkyPoint {
  raDeg: number;
  decDeg: number;
}

export interface MosaicReferenceCandidate {
  filePath: string;
  fileName: string;
  filter: string;
  raDeg: number | null;
  decDeg: number | null;
  offsetFromMedianArcsec: number | null;
  offsetFromMedianPx: number | null;
  dateObs: string | null;
}

export interface MosaicPanelScanSummary {
  panelId: string;
  objectNames: string[];
  lightsByFilter: Record<string, string[]>;
  flatsByFilter: Record<string, string[]>;
  lightCountsByFilter: Record<string, number>;
  flatCountsByFilter: Record<string, number>;
  totalLights: number;
  width: number | null;
  height: number | null;
  focalLengthMm: number | null;
  pixelSizeUm: number | null;
  pixelScaleArcsec: number | null;
  estimatedFovWidthDeg: number | null;
  estimatedFovHeightDeg: number | null;
  medianRaDeg: number | null;
  medianDecDeg: number | null;
  spanRaArcmin: number | null;
  spanDecArcmin: number | null;
  spanMaxPx: number | null;
  dates: string[];
  referenceFilter: string | null;
  centeredReferenceCandidates: MosaicReferenceCandidate[];
}

export interface MosaicPairSeparation {
  panelA: string;
  panelB: string;
  separationDeg: number;
  likelyAdjacent: boolean;
}

export interface MosaicDatasetScanSummary {
  rootDir: string;
  totalFiles: number;
  panelCount: number;
  panels: MosaicPanelScanSummary[];
  sharedFlatsByFilter: Record<string, string[]>;
  darks: string[];
  darksByExposureSec: Record<string, string[]>;
  biases: string[];
  lightExposuresSec: number[];
  detectedBayerPatterns: string[];
  pairSeparations: MosaicPairSeparation[];
  warnings: string[];
}

export interface SolvedPanelFootprint {
  panelId: string;
  filePath: string;
  width: number;
  height: number;
  raDeg: number;
  decDeg: number;
  pixelScaleArcsec: number;
  rotationDeg: number;
  hasDistortionModel: boolean;
  corners: [SkyPoint, SkyPoint, SkyPoint, SkyPoint];
}

export interface MosaicOverlapPair {
  panelA: string;
  panelB: string;
  centerSeparationDeg: number;
  overlapAreaDeg2: number;
  overlapPctOfA: number;
  overlapPctOfB: number;
  overlapPctOfMinPanel: number;
  estimatedOverlapWidthArcmin: number;
  estimatedOverlapWidthPx: number;
  estimatedSeamLengthPx: number;
  isEdgeSeam: boolean;
}

export interface MosaicLayoutReport {
  panelCount: number;
  connected: boolean;
  components: string[][];
  mosaicCenterRaDeg: number;
  mosaicCenterDecDeg: number;
  totalFovWidthDeg: number;
  totalFovHeightDeg: number;
  finestPixelScaleArcsec: number;
  estimatedCanvasWidthPx: number;
  estimatedCanvasHeightPx: number;
  rotationMeanDeg: number;
  rotationMinDeg: number;
  rotationMaxDeg: number;
  rotationSpreadDeg: number;
  minAdjacentOverlapPct: number | null;
  minAdjacentOverlapPx: number | null;
  recommendedMaxCropPx: number | null;
  overlaps: MosaicOverlapPair[];
  panels: SolvedPanelFootprint[];
  marsCoverage?: MarsCoverageResult;
  warnings: string[];
}

export interface StitchMosaicInputItem {
  filePath: string;
  filter?: string;
}

export interface StitchMosaicAstrometricParams {
  inputFiles: StitchMosaicInputItem[];
  projectDir: string;
  solutionReferencePath?: string;
  projection?:
    | 'auto'
    | 'gnomonic'
    | 'stereographic'
    | 'plate_carree'
    | 'mercator'
    | 'hammer_aitoff'
    | 'zenithal_equal_area'
    | 'orthographic';
  resolutionMode?: 'finest' | 'coarsest';
  rotationMode?: 'mean' | 'anchor' | 'north_up' | 'south_up';
  normalization?: 'photometric' | 'global' | 'none';
  saturationThreshold?: number;
  equalizeBackground?: boolean;
  equalizeTexture?: boolean;
  seamStars?: 'separation' | 'halos' | 'none';
  mosaicScales?: number;
  frameGradientCorrection?: 'none' | 'mars' | 'gc' | 'flatten';
  frameGradientScale?: number;
  mosaicGradientCorrection?: boolean;
  mosaicGradientScale?: number;
  edgeCorrection?: boolean;
  allowMarsMosaics?: boolean;
  interpolation?:
    | 'lanczos3'
    | 'lanczos4'
    | 'lanczos5'
    | 'quintic_bspline'
    | 'bicubic_spline'
    | 'bilinear';
  writeMosaicFrames?: boolean;
  openWindows?: boolean;
  copyInputImages?: boolean;
}

export interface StitchMosaicGmmParams {
  inputFiles: string[];
  outputPath: string;
  combination?: 'Overlay' | 'Average';
  shrinkRadius?: number;
  featherRadius?: number;
  blackPoint?: number;
  openWindow?: boolean;
}

function roundTo(value: number, factor: number): number {
  return Math.round(value * factor) / factor;
}

function medianOf(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }

  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function normalizeRaNear(raDeg: number, refRaDeg: number): number {
  let value = raDeg;

  while (value - refRaDeg > HALF_CIRCLE_DEG) {
    value -= FULL_CIRCLE_DEG;
  }

  while (value - refRaDeg < -HALF_CIRCLE_DEG) {
    value += FULL_CIRCLE_DEG;
  }

  return value;
}

function wrapRaDeg(raDeg: number): number {
  const wrapped = raDeg % FULL_CIRCLE_DEG;

  return wrapped < 0 ? wrapped + FULL_CIRCLE_DEG : wrapped;
}

function circularMedianRa(raValues: number[]): number | null {
  if (raValues.length === 0) {
    return null;
  }

  const ref = raValues[0];
  const unwrapped = raValues.map((ra) => normalizeRaNear(ra, ref));
  const med = medianOf(unwrapped);

  return med === null ? null : wrapRaDeg(med);
}

function detectPanelIdFromPath(rootDir: string, filePath: string): string | null {
  const relDir = relative(rootDir, dirname(filePath));

  if (!relDir || relDir === '.' || relDir.startsWith('..')) {
    return null;
  }

  const segments = relDir.split(sep).filter(Boolean);

  for (const segment of segments) {
    if (PANEL_FOLDER_PATTERN.test(segment)) {
      return segment;
    }
  }

  // If the top directory isn't a generic LIGHT/FLAT/filter folder, treat it as a panel folder.
  if (segments.length >= 2 && !CALIBRATION_FOLDER_PATTERN.test(segments[0])) {
    return segments[0];
  }

  return null;
}

function pickReferenceFilter(lightsByFilter: Record<string, string[]>): string | null {
  const filters = Object.keys(lightsByFilter).filter((flt) => lightsByFilter[flt].length > 0);

  if (filters.length === 0) {
    return null;
  }

  for (const preferred of REFERENCE_FILTER_PRIORITY) {
    if (filters.includes(preferred)) {
      return preferred;
    }
  }

  return filters.sort((a, b) => a.localeCompare(b))[0];
}

function assignPanelsBySpatialClusters(frames: ScannedFrame[]): Map<string, string> {
  const map = new Map<string, string>();
  const lightFrames = frames.filter(
    (f) => f.frameType === 'light' && f.raDeg !== null && f.raDeg !== undefined && f.decDeg !== null
  );

  if (lightFrames.length === 0) {
    return map;
  }

  let radiusDeg = DEFAULT_CLUSTER_RADIUS_DEG;
  const sample = lightFrames.find((f) => f.width && f.height && f.focalLengthMm && f.pixelSizeUm);

  if (sample && sample.width && sample.height && sample.focalLengthMm && sample.pixelSizeUm) {
    const scaleArcsec = (ARCSEC_PER_RAD * sample.pixelSizeUm) / (sample.focalLengthMm * 1000);
    const minSideDeg = (Math.min(sample.width, sample.height) * scaleArcsec) / ARCSEC_PER_DEG;
    radiusDeg = Math.max(0.1, minSideDeg * SPATIAL_CLUSTER_FOV_FRACTION);
  }

  const clusters: { raDeg: number; decDeg: number; members: ScannedFrame[] }[] = [];

  for (const frame of lightFrames) {
    const ra = frame.raDeg as number;
    const dec = frame.decDeg as number;
    let matched = false;

    for (const cluster of clusters) {
      if (angularSeparationDeg(ra, dec, cluster.raDeg, cluster.decDeg) <= radiusDeg) {
        cluster.members.push(frame);
        matched = true;
        break;
      }
    }

    if (!matched) {
      clusters.push({ raDeg: ra, decDeg: dec, members: [frame] });
    }
  }

  clusters.forEach((cluster, index) => {
    const label = `Panel${index + 1}`;

    for (const member of cluster.members) {
      map.set(member.filePath, label);
    }
  });

  return map;
}

export async function scanMosaicDataset(
  rootDir: string,
  options: { referenceFilter?: string; topCandidates?: number } = {}
): Promise<MosaicDatasetScanSummary> {
  const topCandidates = options.topCandidates ?? DEFAULT_TOP_CANDIDATES;
  const files = await collectAstroFiles(rootDir, true);
  const frames: ScannedFrame[] = [];

  for (const filePath of files) {
    frames.push(await scanAstroFrame(filePath));
  }

  const panelBuckets = new Map<string, { lights: ScannedFrame[]; flats: ScannedFrame[] }>();
  const sharedFlatsByFilter: Record<string, string[]> = {};
  const darks: string[] = [];
  const darksByExposureSec: Record<string, string[]> = {};
  const biases: string[] = [];
  const lightExposureSet = new Set<number>();
  const bayerSet = new Set<string>();

  const pathPanelByFile = new Map<string, string | null>();
  let anyPathPanel = false;

  for (const frame of frames) {
    if (frame.frameType === 'light' || frame.frameType === 'flat') {
      const panelId = detectPanelIdFromPath(rootDir, frame.filePath);
      pathPanelByFile.set(frame.filePath, panelId);

      if (panelId) {
        anyPathPanel = true;
      }
    }
  }

  const spatialFallback = anyPathPanel
    ? new Map<string, string>()
    : assignPanelsBySpatialClusters(frames);

  for (const frame of frames) {
    if (frame.bayerPattern) {
      bayerSet.add(frame.bayerPattern);
    }

    if (frame.frameType === 'bias') {
      biases.push(frame.filePath);
      continue;
    }

    if (frame.frameType === 'dark') {
      darks.push(frame.filePath);
      const expKey = frame.exposureSec !== null ? `${Math.round(frame.exposureSec)}s` : 'unknown';
      darksByExposureSec[expKey] = darksByExposureSec[expKey] || [];
      darksByExposureSec[expKey].push(frame.filePath);
      continue;
    }

    if (frame.frameType === 'light') {
      if (frame.exposureSec !== null) {
        lightExposureSet.add(Math.round(frame.exposureSec));
      }

      const panelId =
        pathPanelByFile.get(frame.filePath) ||
        spatialFallback.get(frame.filePath) ||
        frame.objectName ||
        'Panel1';

      const bucket = panelBuckets.get(panelId) ?? { lights: [], flats: [] };
      bucket.lights.push(frame);
      panelBuckets.set(panelId, bucket);
      continue;
    }

    if (frame.frameType === 'flat') {
      const panelId = pathPanelByFile.get(frame.filePath);

      if (panelId) {
        const bucket = panelBuckets.get(panelId) ?? { lights: [], flats: [] };
        bucket.flats.push(frame);
        panelBuckets.set(panelId, bucket);
      } else {
        sharedFlatsByFilter[frame.filter] = sharedFlatsByFilter[frame.filter] || [];
        sharedFlatsByFilter[frame.filter].push(frame.filePath);
      }
    }
  }

  const warnings: string[] = [];

  if (darks.length === 0) {
    warnings.push(
      'No dark frames found; calibrate lights with master bias + master flat + pedestal (100) and run cosmetic_correction.'
    );
  }

  if (biases.length === 0) {
    warnings.push('No bias frames found; calibration will proceed without master bias.');
  }

  const panels: MosaicPanelScanSummary[] = [];
  const sortedPanelIds = Array.from(panelBuckets.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );

  for (const panelId of sortedPanelIds) {
    const bucket = panelBuckets.get(panelId);

    if (!bucket || bucket.lights.length === 0) {
      continue;
    }

    const lightsByFilter: Record<string, string[]> = {};
    const flatsByFilter: Record<string, string[]> = {};
    const lightCountsByFilter: Record<string, number> = {};
    const flatCountsByFilter: Record<string, number> = {};
    const objectNameSet = new Set<string>();
    const dateSet = new Set<string>();
    const raValues: number[] = [];
    const decValues: number[] = [];

    for (const light of bucket.lights) {
      lightsByFilter[light.filter] = lightsByFilter[light.filter] || [];
      lightsByFilter[light.filter].push(light.filePath);

      if (light.objectName) {
        objectNameSet.add(light.objectName);
      }

      if (light.dateObs) {
        dateSet.add(light.dateObs.slice(0, 10));
      }

      if (
        light.raDeg !== null &&
        light.raDeg !== undefined &&
        light.decDeg !== null &&
        light.decDeg !== undefined
      ) {
        raValues.push(light.raDeg);
        decValues.push(light.decDeg);
      }
    }

    for (const flat of bucket.flats) {
      flatsByFilter[flat.filter] = flatsByFilter[flat.filter] || [];
      flatsByFilter[flat.filter].push(flat.filePath);
    }

    for (const flt of Object.keys(lightsByFilter)) {
      lightsByFilter[flt].sort((a, b) => a.localeCompare(b));
      lightCountsByFilter[flt] = lightsByFilter[flt].length;

      const hasPanelFlats = (flatsByFilter[flt]?.length ?? 0) > 0;
      const hasSharedFlats = (sharedFlatsByFilter[flt]?.length ?? 0) > 0;

      if (!hasPanelFlats && !hasSharedFlats) {
        warnings.push(
          `Panel '${panelId}' filter '${flt}' has no matching per-panel or shared flats.`
        );
      }
    }

    for (const flt of Object.keys(flatsByFilter)) {
      flatsByFilter[flt].sort((a, b) => a.localeCompare(b));
      flatCountsByFilter[flt] = flatsByFilter[flt].length;
    }

    const firstLight = bucket.lights[0];
    const width = firstLight.width;
    const height = firstLight.height;
    const focalLengthMm =
      bucket.lights.find((f) => f.focalLengthMm !== null && f.focalLengthMm !== undefined)
        ?.focalLengthMm ?? null;
    const pixelSizeUm =
      bucket.lights.find((f) => f.pixelSizeUm !== null && f.pixelSizeUm !== undefined)
        ?.pixelSizeUm ?? null;
    const pixelScaleArcsec =
      focalLengthMm && pixelSizeUm
        ? roundTo((ARCSEC_PER_RAD * pixelSizeUm) / (focalLengthMm * 1000), ROUND_FOUR_DECIMALS)
        : null;
    const estimatedFovWidthDeg =
      width && pixelScaleArcsec
        ? roundTo((width * pixelScaleArcsec) / ARCSEC_PER_DEG, ROUND_FOUR_DECIMALS)
        : null;
    const estimatedFovHeightDeg =
      height && pixelScaleArcsec
        ? roundTo((height * pixelScaleArcsec) / ARCSEC_PER_DEG, ROUND_FOUR_DECIMALS)
        : null;

    const medianRaDeg = circularMedianRa(raValues);
    const medianDecDeg = medianOf(decValues);
    let spanRaArcmin: number | null = null;
    let spanDecArcmin: number | null = null;
    let spanMaxPx: number | null = null;

    if (medianRaDeg !== null && medianDecDeg !== null && raValues.length > 0) {
      const normalizedRas = raValues.map((ra) => normalizeRaNear(ra, medianRaDeg));
      const minRa = Math.min(...normalizedRas);
      const maxRa = Math.max(...normalizedRas);
      const minDec = Math.min(...decValues);
      const maxDec = Math.max(...decValues);
      const cosDec = Math.cos(medianDecDeg * DEG_TO_RAD);

      spanRaArcmin = roundTo((maxRa - minRa) * cosDec * ARCMIN_PER_DEG, ROUND_TWO_DECIMALS);
      spanDecArcmin = roundTo((maxDec - minDec) * ARCMIN_PER_DEG, ROUND_TWO_DECIMALS);

      if (pixelScaleArcsec) {
        const maxSpanArcsec = Math.max(spanRaArcmin, spanDecArcmin) * ARCMIN_PER_DEG;
        spanMaxPx = Math.round(maxSpanArcsec / pixelScaleArcsec);
      }

      if (Math.max(spanRaArcmin, spanDecArcmin) > LARGE_SCATTER_ARCMIN_THRESHOLD) {
        warnings.push(
          `Panel '${panelId}' has ${spanRaArcmin}' x ${spanDecArcmin}' pointing scatter (~${spanMaxPx ?? '?'} px). ` +
            'Pick a well-centered reference frame from centeredReferenceCandidates so stacking does not shrink panel overlaps.'
        );
      }
    }

    const referenceFilter =
      options.referenceFilter && lightsByFilter[options.referenceFilter]?.length
        ? options.referenceFilter
        : pickReferenceFilter(lightsByFilter);

    const candidateFrames = referenceFilter
      ? bucket.lights.filter((f) => f.filter === referenceFilter)
      : bucket.lights;

    const candidates: MosaicReferenceCandidate[] = candidateFrames.map((frame) => {
      let offsetArcsec: number | null = null;
      let offsetPx: number | null = null;

      if (
        medianRaDeg !== null &&
        medianDecDeg !== null &&
        frame.raDeg !== null &&
        frame.raDeg !== undefined &&
        frame.decDeg !== null &&
        frame.decDeg !== undefined
      ) {
        offsetArcsec = roundTo(
          angularSeparationDeg(frame.raDeg, frame.decDeg, medianRaDeg, medianDecDeg) *
            ARCSEC_PER_DEG,
          ROUND_TWO_DECIMALS
        );

        if (pixelScaleArcsec) {
          offsetPx = roundTo(offsetArcsec / pixelScaleArcsec, ROUND_TWO_DECIMALS);
        }
      }

      return {
        filePath: frame.filePath,
        fileName: frame.fileName,
        filter: frame.filter,
        raDeg: frame.raDeg ?? null,
        decDeg: frame.decDeg ?? null,
        offsetFromMedianArcsec: offsetArcsec,
        offsetFromMedianPx: offsetPx,
        dateObs: frame.dateObs ?? null,
      };
    });

    candidates.sort((a, b) => {
      const da = a.offsetFromMedianArcsec ?? Number.POSITIVE_INFINITY;
      const db = b.offsetFromMedianArcsec ?? Number.POSITIVE_INFINITY;

      if (da !== db) {
        return da - db;
      }

      return a.fileName.localeCompare(b.fileName);
    });

    panels.push({
      panelId,
      objectNames: Array.from(objectNameSet).sort((a, b) => a.localeCompare(b)),
      lightsByFilter,
      flatsByFilter,
      lightCountsByFilter,
      flatCountsByFilter,
      totalLights: bucket.lights.length,
      width,
      height,
      focalLengthMm,
      pixelSizeUm,
      pixelScaleArcsec,
      estimatedFovWidthDeg,
      estimatedFovHeightDeg,
      medianRaDeg: medianRaDeg !== null ? roundTo(medianRaDeg, ROUND_FOUR_DECIMALS) : null,
      medianDecDeg: medianDecDeg !== null ? roundTo(medianDecDeg, ROUND_FOUR_DECIMALS) : null,
      spanRaArcmin,
      spanDecArcmin,
      spanMaxPx,
      dates: Array.from(dateSet).sort((a, b) => a.localeCompare(b)),
      referenceFilter,
      centeredReferenceCandidates: candidates.slice(0, topCandidates),
    });
  }

  const pairSeparations: MosaicPairSeparation[] = [];

  for (let i = 0; i < panels.length; i++) {
    for (let j = i + 1; j < panels.length; j++) {
      const a = panels[i];
      const b = panels[j];

      if (
        a.medianRaDeg === null ||
        a.medianDecDeg === null ||
        b.medianRaDeg === null ||
        b.medianDecDeg === null
      ) {
        continue;
      }

      const sepDeg = roundTo(
        angularSeparationDeg(a.medianRaDeg, a.medianDecDeg, b.medianRaDeg, b.medianDecDeg),
        ROUND_FOUR_DECIMALS
      );
      const maxAxisDeg = Math.max(
        a.estimatedFovWidthDeg ?? 0,
        a.estimatedFovHeightDeg ?? 0,
        b.estimatedFovWidthDeg ?? 0,
        b.estimatedFovHeightDeg ?? 0
      );
      const likelyAdjacent = maxAxisDeg > 0 ? sepDeg < maxAxisDeg * 1.05 : false;

      pairSeparations.push({
        panelA: a.panelId,
        panelB: b.panelId,
        separationDeg: sepDeg,
        likelyAdjacent,
      });
    }
  }

  if (panels.length < 2) {
    warnings.push(
      `Only ${panels.length} panel(s) detected. Verify folder layout or OBJECT headers if this is a multi-panel mosaic.`
    );
  }

  return {
    rootDir,
    totalFiles: frames.length,
    panelCount: panels.length,
    panels,
    sharedFlatsByFilter,
    darks,
    darksByExposureSec,
    biases,
    lightExposuresSec: Array.from(lightExposureSet).sort((a, b) => a - b),
    detectedBayerPatterns: Array.from(bayerSet),
    pairSeparations,
    warnings,
  };
}

function projectToGnomonicDeg(point: SkyPoint, centerRaDeg: number, centerDecDeg: number): Point2D {
  const a = point.raDeg * DEG_TO_RAD;
  const d = point.decDeg * DEG_TO_RAD;
  const a0 = centerRaDeg * DEG_TO_RAD;
  const d0 = centerDecDeg * DEG_TO_RAD;
  const da = a - a0;
  const cosC = Math.sin(d0) * Math.sin(d) + Math.cos(d0) * Math.cos(d) * Math.cos(da);
  const denom = Math.max(1e-9, cosC);

  // Standard sky tangent plane: +x = East (increasing RA), +y = North (increasing Dec).
  const xRad = (Math.cos(d) * Math.sin(da)) / denom;
  const yRad = (Math.cos(d0) * Math.sin(d) - Math.sin(d0) * Math.cos(d) * Math.cos(da)) / denom;

  return {
    x: xRad * RAD_TO_DEG,
    y: yRad * RAD_TO_DEG,
  };
}

function signedPolygonArea(poly: Point2D[]): number {
  let sum = 0;

  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    sum += p1.x * p2.y - p2.x * p1.y;
  }

  return sum / 2;
}

function ensureCounterClockwise(poly: Point2D[]): Point2D[] {
  return signedPolygonArea(poly) < 0 ? [...poly].reverse() : poly;
}

function clipConvexPolygon(subject: Point2D[], clip: Point2D[]): Point2D[] {
  let output = ensureCounterClockwise(subject);
  const clipCcw = ensureCounterClockwise(clip);

  for (let i = 0; i < clipCcw.length; i++) {
    if (output.length === 0) {
      return [];
    }

    const cp1 = clipCcw[i];
    const cp2 = clipCcw[(i + 1) % clipCcw.length];
    const input = output;
    output = [];

    const isInside = (p: Point2D): boolean =>
      (cp2.x - cp1.x) * (p.y - cp1.y) - (cp2.y - cp1.y) * (p.x - cp1.x) >= -1e-12;

    const intersect = (s: Point2D, e: Point2D): Point2D => {
      const dcX = cp1.x - cp2.x;
      const dcY = cp1.y - cp2.y;
      const dpX = s.x - e.x;
      const dpY = s.y - e.y;
      const n1 = cp1.x * cp2.y - cp1.y * cp2.x;
      const n2 = s.x * e.y - s.y * e.x;
      const denom = dcX * dpY - dcY * dpX;

      if (Math.abs(denom) < 1e-15) {
        return e;
      }

      return {
        x: (n1 * dpX - n2 * dcX) / denom,
        y: (n1 * dpY - n2 * dcY) / denom,
      };
    };

    let s = input[input.length - 1];

    for (const e of input) {
      if (isInside(e)) {
        if (!isInside(s)) {
          output.push(intersect(s, e));
        }

        output.push(e);
      } else if (isInside(s)) {
        output.push(intersect(s, e));
      }

      s = e;
    }
  }

  return output;
}

function projectedWidthAlongAxis(poly: Point2D[], axisX: number, axisY: number): number {
  if (poly.length === 0) {
    return 0;
  }

  let minProj = Number.POSITIVE_INFINITY;
  let maxProj = Number.NEGATIVE_INFINITY;

  for (const p of poly) {
    const proj = p.x * axisX + p.y * axisY;

    if (proj < minProj) {
      minProj = proj;
    }

    if (proj > maxProj) {
      maxProj = proj;
    }
  }

  return Math.max(0, maxProj - minProj);
}

export function computeMosaicLayoutMetrics(panels: SolvedPanelFootprint[]): MosaicLayoutReport {
  if (panels.length === 0) {
    throw new Error('At least one solved panel is required to compute mosaic layout metrics.');
  }

  const refRa = panels[0].raDeg;
  const meanRa = wrapRaDeg(
    panels.reduce((acc, p) => acc + normalizeRaNear(p.raDeg, refRa), 0) / panels.length
  );
  const meanDec = panels.reduce((acc, p) => acc + p.decDeg, 0) / panels.length;

  const projectedPanels = panels.map((panel) => {
    const poly = ensureCounterClockwise(
      panel.corners.map((corner) => projectToGnomonicDeg(corner, meanRa, meanDec))
    );
    const areaDeg2 = Math.abs(signedPolygonArea(poly));
    const center = projectToGnomonicDeg(
      { raDeg: panel.raDeg, decDeg: panel.decDeg },
      meanRa,
      meanDec
    );

    return { panel, poly, areaDeg2, center };
  });

  // Compute rotation spread modulo 180 deg so meridian-flipped panels (180 deg offset) do not look misaligned.
  const refRot = panels[0].rotationDeg;
  const unwrappedRots = panels.map((p) => {
    let r = p.rotationDeg;

    while (r - refRot > HALF_CIRCLE_DEG / 2) {
      r -= HALF_CIRCLE_DEG;
    }

    while (r - refRot < -HALF_CIRCLE_DEG / 2) {
      r += HALF_CIRCLE_DEG;
    }

    return r;
  });

  const rotationMeanDeg = unwrappedRots.reduce((a, b) => a + b, 0) / unwrappedRots.length;
  const rotationMinDeg = Math.min(...unwrappedRots);
  const rotationMaxDeg = Math.max(...unwrappedRots);
  const rotationSpreadDeg = rotationMaxDeg - rotationMinDeg;

  // Rotate projected points into the mean panel orientation frame to get accurate tight FOV.
  const rotRad = -rotationMeanDeg * DEG_TO_RAD;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const item of projectedPanels) {
    for (const pt of item.poly) {
      const rx = pt.x * cosR - pt.y * sinR;
      const ry = pt.x * sinR + pt.y * cosR;

      if (rx < minX) {
        minX = rx;
      }

      if (rx > maxX) {
        maxX = rx;
      }

      if (ry < minY) {
        minY = ry;
      }

      if (ry > maxY) {
        maxY = ry;
      }
    }
  }

  const totalFovWidthDeg = Math.max(0, maxX - minX);
  const totalFovHeightDeg = Math.max(0, maxY - minY);
  const finestPixelScaleArcsec = Math.min(...panels.map((p) => p.pixelScaleArcsec));
  const estimatedCanvasWidthPx = Math.round(
    (totalFovWidthDeg * ARCSEC_PER_DEG) / finestPixelScaleArcsec
  );
  const estimatedCanvasHeightPx = Math.round(
    (totalFovHeightDeg * ARCSEC_PER_DEG) / finestPixelScaleArcsec
  );

  const overlaps: MosaicOverlapPair[] = [];
  const adjacency = new Map<string, Set<string>>();

  for (const p of panels) {
    adjacency.set(p.panelId, new Set<string>());
  }

  for (let i = 0; i < projectedPanels.length; i++) {
    for (let j = i + 1; j < projectedPanels.length; j++) {
      const a = projectedPanels[i];
      const b = projectedPanels[j];
      const inter = clipConvexPolygon(a.poly, b.poly);
      const areaDeg2 = inter.length >= 3 ? Math.abs(signedPolygonArea(inter)) : 0;

      if (areaDeg2 <= 1e-8) {
        continue;
      }

      const pctA = a.areaDeg2 > 0 ? (areaDeg2 / a.areaDeg2) * PERCENT_SCALE : 0;
      const pctB = b.areaDeg2 > 0 ? (areaDeg2 / b.areaDeg2) * PERCENT_SCALE : 0;
      const minPct = Math.min(pctA, pctB);

      const dx = b.center.x - a.center.x;
      const dy = b.center.y - a.center.y;
      const dist = Math.hypot(dx, dy);
      const axisX = dist > 1e-9 ? dx / dist : 1;
      const axisY = dist > 1e-9 ? dy / dist : 0;
      const overlapWidthDeg = projectedWidthAlongAxis(inter, axisX, axisY);
      const seamLengthDeg = projectedWidthAlongAxis(inter, -axisY, axisX);
      const overlapWidthArcmin = overlapWidthDeg * ARCMIN_PER_DEG;
      const overlapWidthPx = Math.round(
        (overlapWidthDeg * ARCSEC_PER_DEG) / finestPixelScaleArcsec
      );
      const seamLengthPx = Math.round((seamLengthDeg * ARCSEC_PER_DEG) / finestPixelScaleArcsec);
      const minPanelSidePx = Math.min(a.panel.width, a.panel.height, b.panel.width, b.panel.height);
      const isEdgeSeam = seamLengthPx >= minPanelSidePx * EDGE_SEAM_LENGTH_FRACTION;

      overlaps.push({
        panelA: a.panel.panelId,
        panelB: b.panel.panelId,
        centerSeparationDeg: roundTo(
          angularSeparationDeg(a.panel.raDeg, a.panel.decDeg, b.panel.raDeg, b.panel.decDeg),
          ROUND_FOUR_DECIMALS
        ),
        overlapAreaDeg2: roundTo(areaDeg2, ROUND_FOUR_DECIMALS),
        overlapPctOfA: roundTo(pctA, ROUND_TWO_DECIMALS),
        overlapPctOfB: roundTo(pctB, ROUND_TWO_DECIMALS),
        overlapPctOfMinPanel: roundTo(minPct, ROUND_TWO_DECIMALS),
        estimatedOverlapWidthArcmin: roundTo(overlapWidthArcmin, ROUND_TWO_DECIMALS),
        estimatedOverlapWidthPx: overlapWidthPx,
        estimatedSeamLengthPx: seamLengthPx,
        isEdgeSeam,
      });

      if (minPct >= MIN_CONNECTED_OVERLAP_PCT) {
        adjacency.get(a.panel.panelId)?.add(b.panel.panelId);
        adjacency.get(b.panel.panelId)?.add(a.panel.panelId);
      }
    }
  }

  // BFS connected components
  const visited = new Set<string>();
  const components: string[][] = [];

  for (const panel of panels) {
    if (visited.has(panel.panelId)) {
      continue;
    }

    const queue = [panel.panelId];
    const comp: string[] = [];
    visited.add(panel.panelId);

    while (queue.length > 0) {
      const current = queue.shift() as string;
      comp.push(current);

      for (const next of adjacency.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    components.push(comp);
  }

  const connected = components.length <= 1;

  // Measure minimum seam overlap across true edge-adjacent panel seams (ignoring diagonal corner intersections).
  const edgeSeams = overlaps.filter((o) => o.isEdgeSeam);
  const seamPairs = edgeSeams.length > 0 ? edgeSeams : overlaps;
  const minAdjacentOverlapPct =
    seamPairs.length > 0 ? Math.min(...seamPairs.map((o) => o.overlapPctOfMinPanel)) : null;
  const minAdjacentOverlapPx =
    seamPairs.length > 0 ? Math.min(...seamPairs.map((o) => o.estimatedOverlapWidthPx)) : null;
  const recommendedMaxCropPx =
    minAdjacentOverlapPx !== null
      ? Math.max(0, Math.floor(minAdjacentOverlapPx * SAFE_CROP_FRACTION_OF_OVERLAP))
      : null;

  const warnings: string[] = [];

  if (!connected) {
    warnings.push(
      `Mosaic has a gap: panels form ${components.length} disconnected groups (${components.map((c) => `[${c.join(', ')}]`).join(' vs ')}).`
    );
  }

  for (const panel of panels) {
    if (!panel.hasDistortionModel) {
      warnings.push(
        `Panel '${panel.panelId}' has no 2D surface spline distortion model; re-solve with distortionCorrection=true before stitching.`
      );
    }
  }

  if (minAdjacentOverlapPct !== null && minAdjacentOverlapPct < MIN_OVERLAP_PCT_WARNING) {
    warnings.push(
      `Narrowest seam overlap is ${minAdjacentOverlapPct}% (~${minAdjacentOverlapPx} px). Keep pre-stitch border crops <= ${recommendedMaxCropPx} px so overlaps stay intact.`
    );
  } else if (minAdjacentOverlapPx !== null && minAdjacentOverlapPx < MIN_OVERLAP_PX_WARNING) {
    warnings.push(
      `Narrowest seam overlap width is ${minAdjacentOverlapPx} px (< ${MIN_OVERLAP_PX_WARNING} px). AstrometricRegistration will limit blend scales; avoid aggressive border cropping.`
    );
  }

  if (rotationSpreadDeg > MAX_ROTATION_SPREAD_DEG_WARNING) {
    warnings.push(
      `Panel rotation varies by ${roundTo(rotationSpreadDeg, ROUND_TWO_DECIMALS)} deg across panels; expect corner cropping on the stitched mosaic.`
    );
  }

  return {
    panelCount: panels.length,
    connected,
    components,
    mosaicCenterRaDeg: roundTo(meanRa, ROUND_FOUR_DECIMALS),
    mosaicCenterDecDeg: roundTo(meanDec, ROUND_FOUR_DECIMALS),
    totalFovWidthDeg: roundTo(totalFovWidthDeg, ROUND_FOUR_DECIMALS),
    totalFovHeightDeg: roundTo(totalFovHeightDeg, ROUND_FOUR_DECIMALS),
    finestPixelScaleArcsec: roundTo(finestPixelScaleArcsec, ROUND_FOUR_DECIMALS),
    estimatedCanvasWidthPx,
    estimatedCanvasHeightPx,
    rotationMeanDeg: roundTo(rotationMeanDeg, ROUND_TWO_DECIMALS),
    rotationMinDeg: roundTo(rotationMinDeg, ROUND_TWO_DECIMALS),
    rotationMaxDeg: roundTo(rotationMaxDeg, ROUND_TWO_DECIMALS),
    rotationSpreadDeg: roundTo(rotationSpreadDeg, ROUND_TWO_DECIMALS),
    minAdjacentOverlapPct:
      minAdjacentOverlapPct !== null ? roundTo(minAdjacentOverlapPct, ROUND_TWO_DECIMALS) : null,
    minAdjacentOverlapPx,
    recommendedMaxCropPx,
    overlaps,
    panels,
    warnings,
  };
}

export function buildAnalyzeMosaicCompositionCode(
  panels: {
    panelId: string;
    filePath: string;
    raDeg?: number;
    decDeg?: number;
    focalLengthMm?: number;
    pixelSizeUm?: number;
  }[],
  options: { distortionCorrection?: boolean; vizierServer?: string } = {}
): string {
  const distortion = options.distortionCorrection !== false;
  const serializedPanels = JSON.stringify(
    panels.map((p) => ({
      panelId: p.panelId,
      filePath: toPjsrPath(p.filePath),
      raDeg: p.raDeg ?? null,
      decDeg: p.decDeg ?? null,
      focalLengthMm: p.focalLengthMm ?? null,
      pixelSizeUm: p.pixelSizeUm ?? null,
    }))
  );

  return `
    (function() {
      if (typeof ImageSolver !== 'function') {
        throw new Error('ImageSolver library is not loaded. Run "npm run setup" and check PixInsight version.');
      }
      ${
        options.vizierServer
          ? `
            Settings.write('ImageSolver/solver/catalogMode', 2, 1);
            Settings.write('ImageSolver/solver/catalog', 14, 'Gaia DR3');
            Settings.write('ImageSolver/solver/vizierServer', 14, ${jsStr(options.vizierServer)});
            Settings.write('ImageSolver/solver/autoMagnitude', 0, true);
          `
          : ''
      }
      var items = ${serializedPanels};
      var solved = [];
      for (var i = 0; i < items.length; ++i) {
        var item = items[i];
        ${pjsrSafeOpenWindow('w', 'item.filePath')}
        try {
          var v = w.mainView;
          var solver = new ImageSolver();
          if (typeof solver.initialize === 'function') {
            solver.initialize(w, false);
          } else {
            solver.Init(w, false);
          }
          if (solver.solverCfg && typeof solver.solverCfg.distortionCorrection === 'boolean') {
            solver.solverCfg.distortionCorrection = ${distortion ? 'true' : 'false'};
          }
          if (item.raDeg !== null) solver.metadata.ra = item.raDeg;
          if (item.decDeg !== null) solver.metadata.dec = item.decDeg;
          if (item.focalLengthMm !== null) solver.metadata.focal = item.focalLengthMm;
          if (item.pixelSizeUm !== null) solver.metadata.xpixsz = item.pixelSizeUm;
          var ok = (typeof solver.solveImage === 'function')
            ? solver.solveImage(w)
            : solver.SolveImage(w);
          if (ok === false || !w.hasAstrometricSolution) {
            throw new Error('ImageSolver failed on panel ' + item.panelId + ' (' + item.filePath + ').');
          }
          var imgW = v.image.width;
          var imgH = v.image.height;
          var cornerPts = [
            w.imageToCelestial(new Point(0, 0)),
            w.imageToCelestial(new Point(imgW, 0)),
            w.imageToCelestial(new Point(imgW, imgH)),
            w.imageToCelestial(new Point(0, imgH))
          ];
          var centerSky = w.imageToCelestial(new Point(imgW * 0.5, imgH * 0.5));
          var topSky = w.imageToCelestial(new Point(imgW * 0.5, imgH * 0.25));
          var dRa = topSky.x - centerSky.x;
          while (dRa > 180) dRa -= 360;
          while (dRa < -180) dRa += 360;
          var cosD = Math.cos(centerSky.y * Math.PI / 180.0);
          var rotDeg = Math.atan2(dRa * cosD, topSky.y - centerSky.y) * 180.0 / Math.PI;
          var hasDist = false;
          try {
            hasDist = Boolean(
              solver.metadata.useDistortionModel ||
              v.hasProperty('AstrometricSolution:ControlPoints:Image') ||
              v.hasProperty('PCL:AstrometricSolution:SplineWorldTransformation:ControlPoints:Image') ||
              v.hasProperty('PCL:AstrometricSolution:SplineWorldTransformation')
            );
          } catch (eD) {}
          solved.push({
            panelId: item.panelId,
            filePath: item.filePath,
            width: imgW,
            height: imgH,
            raDeg: centerSky.x,
            decDeg: centerSky.y,
            pixelScaleArcsec: solver.metadata.resolution * 3600.0,
            rotationDeg: rotDeg,
            hasDistortionModel: hasDist,
            corners: cornerPts.map(function(p) { return { raDeg: p.x, decDeg: p.y }; })
          });
        } finally {
          ${pjsrSafeCloseWindowSnippet('w')}
        }
      }
      return JSON.stringify(solved);
    })();
  `;
}

export function buildAstrometricRegistrationCode(params: StitchMosaicAstrometricParams): string {
  const projectPath = params.projectDir.endsWith('.arproject')
    ? toPjsrPath(params.projectDir)
    : `${toPjsrPath(params.projectDir)}.arproject`;

  const targetItems = params.inputFiles.map((item) => {
    const entry: Record<string, unknown> = {
      path: toPjsrPath(item.filePath),
      enabled: true,
    };

    if (item.filter) {
      entry.filter = item.filter;
    }

    return entry;
  });

  const projMap: Record<string, string> = {
    gnomonic: 'Projection.Gnomonic',
    stereographic: 'Projection.Stereographic',
    plate_carree: 'Projection.PlateCarree',
    mercator: 'Projection.Mercator',
    hammer_aitoff: 'Projection.HammerAitoff',
    zenithal_equal_area: 'Projection.ZenithalEqualArea',
    orthographic: 'Projection.Orthographic',
  };

  const rotMap: Record<string, string> = {
    mean: 'AstrometricRotation.MeanOrientation',
    anchor: 'AstrometricRotation.Anchor',
    north_up: 'AstrometricRotation.NorthUp',
    south_up: 'AstrometricRotation.SouthUp',
  };

  const normMap: Record<string, string> = {
    photometric: 'AstrometricNormalization.Photometric',
    global: 'AstrometricNormalization.Global',
    none: 'AstrometricNormalization.None',
  };

  const seamStarsMap: Record<string, string> = {
    separation: 'MosaicStars.Separation',
    halos: 'MosaicStars.Halos',
    none: 'MosaicStars.None',
  };

  const interpMap: Record<string, string> = {
    lanczos3: 'RegistrationInterpolation.Lanczos3',
    lanczos4: 'RegistrationInterpolation.Lanczos4',
    lanczos5: 'RegistrationInterpolation.Lanczos5',
    quintic_bspline: 'RegistrationInterpolation.CardinalQuinticBSpline',
    bicubic_spline: 'RegistrationInterpolation.BicubicSpline',
    bilinear: 'RegistrationInterpolation.Bilinear',
  };

  const projection = params.projection ?? 'auto';
  const resolutionMode =
    params.resolutionMode === 'coarsest'
      ? 'AstrometricResolution.Coarsest'
      : 'AstrometricResolution.Finest';
  const rotationMode = rotMap[params.rotationMode ?? 'mean'];
  const normalization = normMap[params.normalization ?? 'photometric'];
  const seamStars = seamStarsMap[params.seamStars ?? 'separation'];
  const interpolation = interpMap[params.interpolation ?? 'lanczos3'];
  const frameGrad = params.frameGradientCorrection ?? 'none';

  return `
    (function() {
      if (typeof AstrometricRegistrationProcess !== 'function' || typeof AstrometricRegistrationConfiguration !== 'function') {
        throw new Error(
          'AstrometricRegistration library is not loaded (requires PixInsight 1.9.6+ and npm run setup). ' +
          'Use engine="gradient_merge_mosaic" on older PixInsight versions.'
        );
      }
      var items = ${JSON.stringify(targetItems)};
      for (var i = 0; i < items.length; ++i) {
        if (!File.exists(items[i].path)) {
          throw new Error('Input mosaic panel file not found: ' + items[i].path);
        }
      }
      var solRefPath = ${params.solutionReferencePath ? jsPath(params.solutionReferencePath) : 'null'};
      if (solRefPath && !File.exists(solRefPath)) {
        throw new Error('solutionReferencePath not found: ' + solRefPath);
      }

      var config = new AstrometricRegistrationConfiguration('AstrometricRegistration');
      config.SetDefaults();
      config.mode = RegistrationMode.MosaicFrames;
      config.targetItems = items;
      config.solutionReferenceItem = solRefPath ? { path: solRefPath } : null;
      config.automaticAnchor = true;
      config.projectionAuto = ${projection === 'auto' ? 'true' : 'false'};
      ${projection !== 'auto' ? `config.projection = ${projMap[projection]};` : ''}
      config.resolutionAuto = true;
      config.resolutionMode = ${resolutionMode};
      config.rotationAuto = true;
      config.rotationMode = ${rotationMode};
      config.normalization = ${normalization};
      config.saturationThreshold = ${params.saturationThreshold ?? DEFAULT_SATURATION_THRESHOLD};
      config.saturationRelative = true;
      config.mosaic = true;
      config.mosaicScalesAuto = ${params.mosaicScales === undefined ? 'true' : 'false'};
      ${params.mosaicScales !== undefined ? `config.mosaicScales = ${params.mosaicScales};` : ''}
      config.mosaicBackground = ${params.equalizeBackground !== false ? 'true' : 'false'};
      config.mosaicTexture = ${params.equalizeTexture !== false ? 'true' : 'false'};
      config.mosaicStars = ${seamStars};
      config.frameGradientCorrection = ${frameGrad === 'mars' ? 'true' : 'false'};
      config.frameGradientScaleAuto = ${params.frameGradientScale === undefined ? 'true' : 'false'};
      ${params.frameGradientScale !== undefined ? `config.frameGradientScale = ${params.frameGradientScale};` : ''}
      config.frameGradientCorrectionGC = ${frameGrad === 'gc' ? 'true' : 'false'};
      config.flattenFrames = ${frameGrad === 'flatten' ? 'true' : 'false'};
      config.mosaicGradientCorrection = ${params.mosaicGradientCorrection === true ? 'true' : 'false'};
      config.mosaicGradientScaleAuto = ${params.mosaicGradientScale === undefined ? 'true' : 'false'};
      ${params.mosaicGradientScale !== undefined ? `config.mosaicGradientScale = ${params.mosaicGradientScale};` : ''}
      config.edgeCorrection = ${params.edgeCorrection === true ? 'true' : 'false'};
      config.allowMARSMosaics = ${params.allowMarsMosaics === true ? 'true' : 'false'};
      config.interpolation = ${interpolation};
      config.mosaicFrames = ${params.writeMosaicFrames === true ? 'true' : 'false'};
      config.mosaicWindow = ${params.openWindows !== false ? 'true' : 'false'};
      config.projectImages = ${params.copyInputImages === true ? 'true' : 'false'};
      config.projectCompression = true;
      config.Validate();

      var projectPath = ${jsStr(projectPath)};
      var project = new RegistrationProject({
        title: 'AstrometricRegistration',
        version: '1.1.1',
        extension: '.arproject',
        module: config.module
      });
      if (File.directoryExists(projectPath)) {
        try { project.Attach(projectPath, config); } catch (eAttach) {}
      }
      project.Save(projectPath, config);

      var engine = new AstrometricRegistrationEngine(config.EngineParameters());
      var proc = new AstrometricRegistrationProcess(config, engine, 'AstrometricRegistration');
      proc.version = '1.1.1';
      proc.cache = project.Cache();
      proc.projectDirectory = project.path;
      proc.outputNames = project.outputNames;

      var generated = [];
      proc.onOutput = function(info) {
        if (info && info.kind === 'mosaic') {
          generated.push({
            group: info.group || null,
            width: info.image ? info.image.width : null,
            height: info.image ? info.image.height : null,
            channels: info.image ? info.image.numberOfNominalChannels : null
          });
        }
      };

      try {
        proc.Run();
        proc.CommitOutputs();
      } catch (eRun) {
        try { proc.Rollback(); } catch (eRb) {}
        throw eRun;
      }

      try { project.Save(project.path, config); } catch (eSave) {}

      var mosaics = (proc.mosaicOutputs || []).map(function(m, idx) {
        var meta = generated[idx] || {};
        return {
          filter: m.label || meta.group || 'default',
          outputPath: m.outputPath || null,
          outputViewId: m.outputViewId || null,
          width: meta.width || null,
          height: meta.height || null,
          channels: meta.channels || null
        };
      });

      return JSON.stringify({
        engine: 'astrometric_registration',
        projectDir: project.path,
        succeededFrames: proc.SucceededCount(),
        totalFrames: items.length,
        mosaics: mosaics
      });
    })();
  `;
}

export function buildGradientMergeMosaicCode(params: StitchMosaicGmmParams): string {
  const combination = params.combination ?? 'Overlay';
  const shrinkRadius = params.shrinkRadius ?? DEFAULT_GMM_SHRINK_RADIUS;
  const featherRadius = params.featherRadius ?? DEFAULT_GMM_FEATHER_RADIUS;
  const blackPoint = params.blackPoint ?? DEFAULT_GMM_BLACK_POINT;
  const fileList = params.inputFiles.map((f) => toPjsrPath(f));

  return `
    (function() {
      ${pjsrRequireProcess('GradientMergeMosaic')}
      var files = ${JSON.stringify(fileList)};
      if (files.length < 2) {
        throw new Error('GradientMergeMosaic requires at least two pre-registered mosaic tiles.');
      }
      for (var i = 0; i < files.length; ++i) {
        if (!File.exists(files[i])) {
          throw new Error('Mosaic tile not found: ' + files[i]);
        }
      }
      var beforeIds = ImageWindow.windows.map(function(w) { return w.mainView.id; });
      var P = new GradientMergeMosaic;
      P.images = files.map(function(f) { return [true, f]; });
      P.typeOfCombination = GradientMergeMosaic.${combination};
      P.shrinkCount = ${shrinkRadius};
      P.featherRadius = ${featherRadius};
      P.blackPoint = ${blackPoint};
      P.generateMask = false;
      var ok = P.executeGlobal();
      if (ok === false) {
        throw new Error('GradientMergeMosaic returned false.');
      }
      var outWin = null;
      var afterWs = ImageWindow.windows;
      for (var j = 0; j < afterWs.length; ++j) {
        if (beforeIds.indexOf(afterWs[j].mainView.id) < 0) {
          outWin = afterWs[j];
          break;
        }
      }
      if (!outWin || outWin.isNull) {
        throw new Error('GradientMergeMosaic did not create an output window.');
      }
      var outPath = ${jsPath(params.outputPath)};
      var parentDir = File.extractDrive(outPath) + File.extractDirectory(outPath);
      if (parentDir && !File.directoryExists(parentDir)) {
        File.createDirectory(parentDir, true);
      }
      var saved = outWin.saveAs(outPath, false, false, false, false);
      if (!saved) {
        throw new Error('Failed to save GradientMergeMosaic output to ' + outPath);
      }
      var info = {
        engine: 'gradient_merge_mosaic',
        outputPath: outPath,
        outputViewId: outWin.mainView.id,
        width: outWin.mainView.image.width,
        height: outWin.mainView.image.height,
        channels: outWin.mainView.image.numberOfNominalChannels
      };
      if (${params.openWindow === false ? 'true' : 'false'}) {
        ${pjsrSafeCloseWindowSnippet('outWin')}
        info.outputViewId = null;
      }
      return JSON.stringify(info);
    })();
  `;
}

export function registerMosaicTools(server: McpServer, bridge: BridgeClient): void {
  server.tool(
    'scan_mosaic_dataset',
    'Scan a multi-panel mosaic folder (FITS/XISF), group lights and flats by panel and filter, compute cross-filter RA/Dec pointing scatter, and rank well-centered candidate stacking reference frames per panel before stacking.',
    {
      rootDir: z.string().describe('Root directory containing mosaic panel subfolders or frames'),
      referenceFilter: z
        .string()
        .optional()
        .describe(
          "Preferred filter for per-panel stacking reference candidates (default: 'Ha' > 'L' > 'OSC' > 'R')"
        ),
      topCandidates: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(DEFAULT_TOP_CANDIDATES)
        .describe('Number of closest-to-median reference candidates to return per panel'),
      includeFilePaths: z
        .boolean()
        .default(false)
        .describe(
          'Include full per-panel lightsByFilter/flatsByFilter file path arrays in the output'
        ),
    },
    async ({ rootDir, referenceFilter, topCandidates, includeFilePaths }) => {
      try {
        const summary = await scanMosaicDataset(rootDir, { referenceFilter, topCandidates });
        const payload = includeFilePaths
          ? summary
          : {
              ...summary,
              panels: summary.panels.map((p) => {
                const { lightsByFilter: _l, flatsByFilter: _f, ...rest } = p;

                return rest;
              }),
              sharedFlatCountsByFilter: Object.fromEntries(
                Object.entries(summary.sharedFlatsByFilter).map(([k, v]) => [k, v.length])
              ),
              darkCount: summary.darks.length,
              biasCount: summary.biases.length,
            };

        return okText(JSON.stringify(payload, null, 2));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'analyze_mosaic_composition',
    'Pre-stacking mosaic composition gate: plate-solve one candidate reference frame per panel (with surface-spline distortion), verify grid connectivity, exact pairwise overlaps (pixels and %), rotation spread, safe border crop budget, and MARS coverage BEFORE committing to full stacking.',
    {
      panels: z
        .array(
          z.object({
            panelId: z.string().describe('Panel identifier (e.g. Panel1)'),
            filePath: z
              .string()
              .describe('Absolute path to the candidate reference frame for this panel'),
            raDeg: z.number().optional().describe('Optional RA hint in degrees'),
            decDeg: z.number().optional().describe('Optional Dec hint in degrees'),
            focalLengthMm: z
              .number()
              .positive()
              .optional()
              .describe('Optional focal length hint in mm'),
            pixelSizeUm: z
              .number()
              .positive()
              .optional()
              .describe('Optional pixel size hint in microns'),
          })
        )
        .min(2)
        .describe('Candidate reference frames (one per mosaic panel)'),
      distortionCorrection: z
        .boolean()
        .default(true)
        .describe('Enable 2D surface spline distortion modeling during ImageSolver'),
      vizierServer: z.string().optional().describe('Optional VizieR mirror URL override'),
    },
    async ({ panels, distortionCorrection, vizierServer }) => {
      try {
        const code = buildAnalyzeMosaicCompositionCode(panels, {
          distortionCorrection,
          vizierServer,
        });
        const { parsed, consoleOutput } = await bridge.executePjsr<SolvedPanelFootprint[]>(code, {
          timeoutMs: SOLVE_COMPOSITION_TIMEOUT_MS,
          useSolverRunner: true,
        });

        if (!parsed || !Array.isArray(parsed)) {
          return errText(`Failed to parse composition solve output: ${consoleOutput}`);
        }

        const report = computeMosaicLayoutMetrics(parsed);
        const marsCoverage = await checkMarsCoverage(
          report.mosaicCenterRaDeg,
          report.mosaicCenterDecDeg
        );

        return okText(JSON.stringify({ ...report, marsCoverage }, null, 2));
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );

  server.tool(
    'stitch_mosaic',
    'Seamlessly register, photometrically normalize, and stitch plate-solved mosaic panels using PixInsight 1.9.6 native AstrometricRegistration (multiscale blend, seam star separation, shared multi-filter geometry, optional MARS MGC) or fallback GradientMergeMosaic.',
    {
      engine: z
        .enum(['astrometric_registration', 'gradient_merge_mosaic'])
        .default('astrometric_registration')
        .describe(
          'astrometric_registration (PixInsight 1.9.6+, recommended) or gradient_merge_mosaic (fallback for pre-registered tiles)'
        ),
      inputFiles: z
        .array(
          z.object({
            filePath: z
              .string()
              .describe(
                'Absolute path to a plate-solved panel master (or pre-registered tile for GMM)'
              ),
            filter: z
              .string()
              .optional()
              .describe(
                "Optional explicit MARS filter channel ('Ha', 'OIII', 'SII', 'L', 'R', 'G', 'B')"
              ),
          })
        )
        .min(2)
        .describe(
          'Panel master files to stitch (pass all filters together so AstrometricRegistration builds identical-geometry mosaics)'
        ),
      projectDir: z
        .string()
        .optional()
        .describe(
          'For astrometric_registration: directory path for the .arproject bundle (e.g. D:/tmp/Veil_Out/Veil.arproject)'
        ),
      outputPath: z.string().optional().describe('For gradient_merge_mosaic: output .xisf path'),
      solutionReferencePath: z
        .string()
        .optional()
        .describe(
          'Optional existing mosaic path whose astrometric geometry & dimensions this run adopts pixel-for-pixel'
        ),
      projection: z
        .enum([
          'auto',
          'gnomonic',
          'stereographic',
          'plate_carree',
          'mercator',
          'hammer_aitoff',
          'zenithal_equal_area',
          'orthographic',
        ])
        .default('auto')
        .describe(
          'Sky projection (auto selects Gnomonic <= 10 deg, Mercator <= 90 deg, Stereographic <= 180 deg)'
        ),
      resolutionMode: z
        .enum(['finest', 'coarsest'])
        .default('finest')
        .describe('Automatic mosaic pixel scale selection across panels'),
      rotationMode: z
        .enum(['mean', 'anchor', 'north_up', 'south_up'])
        .default('mean')
        .describe('Mosaic orientation (mean minimizes black borders on rotated mosaics)'),
      normalization: z
        .enum(['photometric', 'global', 'none'])
        .default('photometric')
        .describe(
          'Inter-panel brightness normalization (photometric matches common star fluxes across overlaps)'
        ),
      equalizeBackground: z
        .boolean()
        .default(true)
        .describe('Fit per-panel background offsets and linear planes from overlaps'),
      equalizeTexture: z
        .boolean()
        .default(true)
        .describe('Preserve noise texture across seam bands at the two finest scales'),
      seamStars: z
        .enum(['separation', 'halos', 'none'])
        .default('separation')
        .describe(
          'Seam star handling (separation composes seam stars and backgrounds independently to prevent split/pinched stars)'
        ),
      mosaicScales: z
        .number()
        .int()
        .min(2)
        .max(10)
        .optional()
        .describe(
          'Optional fixed multiband detail scales (omit for automatic overlap-aware scale selection)'
        ),
      frameGradientCorrection: z
        .enum(['none', 'mars', 'gc', 'flatten'])
        .default('none')
        .describe(
          'Optional per-frame gradient correction before stitching (use mars/gc only if overlap check warns >5% disagreement)'
        ),
      frameGradientScale: z
        .number()
        .int()
        .min(128)
        .max(8192)
        .optional()
        .describe(
          'Optional MARS MGC gradient scale in pixels for individual frames (omit for conservative auto max(W,H)/2)'
        ),
      mosaicGradientCorrection: z
        .boolean()
        .default(false)
        .describe(
          'Run global MARS MGC on each finished stitched mosaic (requires MARS coverage for ALL filters in this run)'
        ),
      mosaicGradientScale: z
        .number()
        .int()
        .min(128)
        .max(8192)
        .optional()
        .describe('Optional MARS MGC gradient scale in pixels for the stitched mosaic'),
      edgeCorrection: z
        .boolean()
        .default(false)
        .describe(
          'Enable MGC edge correction on the final outer mosaic boundary (never applied to individual panels)'
        ),
      allowMarsMosaics: z
        .boolean()
        .default(false)
        .describe(
          'Allow MGC to compose multiple MARS reference tiles when the mosaic spans more than one MARS tile'
        ),
      interpolation: z
        .enum(['lanczos3', 'lanczos4', 'lanczos5', 'quintic_bspline', 'bicubic_spline', 'bilinear'])
        .default('lanczos3')
        .describe(
          'Resampling interpolation kernel (lanczos3 is safest against ringing on undersampled stars)'
        ),
      writeMosaicFrames: z
        .boolean()
        .default(false)
        .describe('Also write individual full-canvas reprojected panel frames to disk'),
      openWindows: z
        .boolean()
        .default(true)
        .describe('Open resulting mosaic image(s) as PixInsight windows'),
      gmmCombination: z
        .enum(['Overlay', 'Average'])
        .default('Overlay')
        .describe('For gradient_merge_mosaic: Overlay or Average'),
      gmmShrinkRadius: z
        .number()
        .int()
        .min(0)
        .max(20)
        .default(DEFAULT_GMM_SHRINK_RADIUS)
        .describe('For gradient_merge_mosaic: shrink radius in pixels'),
      gmmFeatherRadius: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(DEFAULT_GMM_FEATHER_RADIUS)
        .describe('For gradient_merge_mosaic: feather radius in pixels'),
    },
    async (params) => {
      try {
        if (params.engine === 'gradient_merge_mosaic') {
          if (!params.outputPath) {
            return errText('outputPath is required when engine="gradient_merge_mosaic".');
          }

          const code = buildGradientMergeMosaicCode({
            inputFiles: params.inputFiles.map((i) => i.filePath),
            outputPath: params.outputPath,
            combination: params.gmmCombination,
            shrinkRadius: params.gmmShrinkRadius,
            featherRadius: params.gmmFeatherRadius,
            openWindow: params.openWindows,
          });
          const { consoleOutput } = await bridge.executePjsr(code, STITCH_MOSAIC_TIMEOUT_MS);

          return okText(consoleOutput);
        }

        if (!params.projectDir) {
          return errText('projectDir is required when engine="astrometric_registration".');
        }

        const code = buildAstrometricRegistrationCode({
          inputFiles: params.inputFiles,
          projectDir: params.projectDir,
          solutionReferencePath: params.solutionReferencePath,
          projection: params.projection,
          resolutionMode: params.resolutionMode,
          rotationMode: params.rotationMode,
          normalization: params.normalization,
          equalizeBackground: params.equalizeBackground,
          equalizeTexture: params.equalizeTexture,
          seamStars: params.seamStars,
          mosaicScales: params.mosaicScales,
          frameGradientCorrection: params.frameGradientCorrection,
          frameGradientScale: params.frameGradientScale,
          mosaicGradientCorrection: params.mosaicGradientCorrection,
          mosaicGradientScale: params.mosaicGradientScale,
          edgeCorrection: params.edgeCorrection,
          allowMarsMosaics: params.allowMarsMosaics,
          interpolation: params.interpolation,
          writeMosaicFrames: params.writeMosaicFrames,
          openWindows: params.openWindows,
        });

        const { consoleOutput } = await bridge.executePjsr(code, {
          timeoutMs: STITCH_MOSAIC_TIMEOUT_MS,
          useMosaicRunner: true,
        });

        return okText(consoleOutput);
      } catch (err) {
        return errText(getErrorMessage(err));
      }
    }
  );
}
