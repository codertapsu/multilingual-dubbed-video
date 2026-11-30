/**
 * The order dubs go in: back to work after a crash, and in the line for the
 * graphics card. Pure.
 */
import type { SeriesInfo } from '@videodubber/shared';

/**
 * Dubs in the order they started (`startedAt`: a run's number, or when a
 * project was last saved), except that a series' parts keep their own order
 * among the places its parts hold. A part retried or continued after its
 * later parts started went behind them for the card, and a part saved later
 * (its warnings) may have started first; the series' order is the one the
 * user asked for (claude-dubber, 2026-11-28).
 */
export function inStartOrder<P extends { series?: SeriesInfo }>(items: readonly P[], startedAt: (p: P) => string | number): P[] {
  const byTime = [...items].sort((a, b) => {
    const x = startedAt(a);
    const y = startedAt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const parts = new Map<string, P[]>();
  for (const p of byTime) {
    if (p.series?.role !== 'part') continue;
    parts.set(p.series.parentId, [...(parts.get(p.series.parentId) ?? []), p]);
  }
  for (const list of parts.values()) list.sort((a, b) => partIndex(a) - partIndex(b));
  const taken = new Map<string, number>();
  return byTime.map((p) => {
    if (p.series?.role !== 'part') return p;
    const series = p.series.parentId;
    const i = taken.get(series) ?? 0;
    taken.set(series, i + 1);
    return parts.get(series)![i]!;
  });
}

function partIndex(p: { series?: SeriesInfo }): number {
  return p.series?.role === 'part' ? p.series.index : 0;
}
