export interface BridgeCommand {
  id: string;
  timestamp: string;
  tool: string;
  process: string;
  parameters: Record<string, unknown>;
  executeMethod?: 'executeGlobal' | 'executeOn';
  targetView?: string | null;
  runner?: 'default' | 'solver' | 'mosaic';
}

export interface BridgeResultSuccess {
  id: string;
  timestamp: string;
  status: 'success';
  process: string;
  duration_ms: number;
  outputs: Record<string, unknown>;
  message?: string;
}

export interface BridgeResultError {
  id: string;
  timestamp: string;
  status: 'error';
  process: string;
  duration_ms: number;
  error: {
    message: string;
    type?: string;
    stack?: string;
  };
}

export interface BridgeResultRunning {
  id: string;
  timestamp: string;
  status: 'running';
  process: string;
  duration_ms: number;
  message?: string;
}

export type BridgeResult = BridgeResultSuccess | BridgeResultError | BridgeResultRunning;

export interface ExecutingCommandInfo {
  id: string;
  tool: string;
  process: string | null;
  startedAt: string;
  codeHead?: string | null;
}

export type BridgeMode = 'ondemand' | 'watcher';

export interface BridgeConfig {
  mode: BridgeMode;
  bridgeDir: string;
  previewsDir: string;
  pollIntervalMs: number;
  defaultTimeoutMs: number;
  batchTimeoutMs: number;
  progressIntervalMs?: number;
  pixinsightPath: string;
  slot?: number;
  runnerScriptPath?: string;
  solverRunnerScriptPath?: string;
  mosaicRunnerScriptPath?: string;
}

export interface OpenImageInfo {
  id: string;
  filePath: string | null;
  width: number;
  height: number;
  channels: number;
  isColor: boolean;
  bitDepth: number;
  hasMask: boolean;
  maskId: string | null;
}

export interface ChannelStatistics {
  channel: number;
  channelName: string;
  mean: number;
  median: number;
  stdDev: number;
  mad: number;
  min: number;
  max: number;
  clippedLowPct: number;
  clippedHighPct: number;
}

export interface MarsDatabaseInfo {
  path: string;
  exists: boolean;
  tileCount: number;
  filters: string[];
}

export interface MarsCoverageResult {
  covered: boolean;
  matchingFilters: string[];
  tileCountsByFilter: Record<string, number>;
  nearestTileDeg: number | null;
  databasePaths: string[];
}

export interface PixInsightCapabilities {
  pixinsightVersion: string;
  v8Version: string;
  watcherVersion: string;
  hasImageSolver: boolean;
  hasAstrometricRegistration?: boolean;
  hasMosaicByCoordinates?: boolean;
  processes: Record<string, boolean>;
  recommendedStarWorkflow: 'starnet2' | 'starxterminator' | 'starmask';
  recommendedGradientWorkflow?: 'mgc_mars' | 'dbe';
  recommendedMosaicWorkflow?: 'astrometric_registration' | 'gradient_merge_mosaic';
  marsDatabases?: MarsDatabaseInfo[];
  gaiaDr3SpFiles?: string[];
}

export interface ScannedFrame {
  filePath: string;
  fileName: string;
  frameType: 'light' | 'dark' | 'flat' | 'bias' | 'unknown';
  filter: string;
  exposureSec: number | null;
  sensorTempC: number | null;
  binning: number | null;
  bayerPattern: string | null;
  objectName: string | null;
  width: number | null;
  height: number | null;
  raDeg?: number | null;
  decDeg?: number | null;
  focalLengthMm?: number | null;
  pixelSizeUm?: number | null;
  dateObs?: string | null;
}

export type DataWorkflow = 'OSC' | 'LRGB' | 'HaLRGB' | 'SHO' | 'HOO';
export type BatchStopStage = 'stack' | 'linear' | 'stretched';
export type StarMode = 'auto' | 'starnet2' | 'starxterminator' | 'mask_only';

export interface BatchStageRecord {
  status: 'pending' | 'completed' | 'skipped' | 'failed';
  startedAt?: string;
  completedAt?: string;
  outputs?: Record<string, unknown>;
  error?: string;
}

export interface BatchManifest {
  jobId: string;
  targetName: string;
  workflow: DataWorkflow;
  createdAt: string;
  updatedAt: string;
  outputDir: string;
  stopAfter: BatchStopStage;
  starMode: StarMode;
  capabilities?: PixInsightCapabilities;
  stages: Record<string, BatchStageRecord>;
  calibrationMasters: {
    bias?: string;
    dark?: string;
    flats: Record<string, string>;
  };
  channelMasters: Record<string, string>;
  linearFiles: Record<string, string>;
  finalFiles: Record<string, string>;
  previews: string[];
  warnings: string[];
}

export type ToolInvocationCategory = 'mutating' | 'read_only' | 'meta';

export type ToolInvocationStatus = 'ok' | 'error';

export interface ToolInvocationRecord {
  seq: number;
  id: string;
  sessionId: string;
  runId: string;
  runLabel: string | null;
  tool: string;
  category: ToolInvocationCategory;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  args: Record<string, unknown>;
  status: ToolInvocationStatus;
  error?: string;
  resultSummary?: string;
}

export interface SessionLogFilter {
  scope?: 'current_run' | 'all_session';
  mutatingOnly?: boolean;
  includeErrors?: boolean;
  sinceSeq?: number;
  limit?: number;
}

export interface LogRunInfo {
  sessionId: string;
  sessionLogPath: string;
  runId: string;
  runLabel: string | null;
  mirrorPath: string | null;
  entryCount: number;
  runEntryCount: number;
}
