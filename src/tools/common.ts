import type { ChannelStatistics } from '../types.js';

const STAT_DECIMALS = 6;
const RANGE_DECIMALS = 5;
const CLIP_PCT_DECIMALS = 3;

export function okText(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
  };
}

export function okJson<T extends Record<string, unknown>>(data: T, textOverride?: string) {
  return {
    content: [{ type: 'text' as const, text: textOverride ?? JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

export function errText(message: string) {
  return {
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }

  return String(err);
}

export function formatChannelStats(viewId: string, stats: ChannelStatistics[]): string {
  const lines = stats.map(
    (s) =>
      `- **${s.channelName}**: median=${s.median.toFixed(STAT_DECIMALS)}, mean=${s.mean.toFixed(STAT_DECIMALS)}, ` +
      `MAD=${s.mad.toFixed(STAT_DECIMALS)}, stdDev=${s.stdDev.toFixed(STAT_DECIMALS)}, ` +
      `range=[${s.min.toFixed(RANGE_DECIMALS)}, ${s.max.toFixed(RANGE_DECIMALS)}], ` +
      `clippedLow=${s.clippedLowPct.toFixed(CLIP_PCT_DECIMALS)}%, clippedHigh=${s.clippedHighPct.toFixed(CLIP_PCT_DECIMALS)}%`
  );

  return `Statistics for **${viewId}**:\n${lines.join('\n')}`;
}
