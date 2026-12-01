/**
 * The scan and the reads behind MCP `rescan_subtitles`
 * (Orchestrator.rescanSubtitles): the burned-in subtitles scanned again by
 * today's rules (PRESENCE_RULES), and only the subtitles the transcript may
 * lack read (subtitleMerge.ts mergeCandidates), each at its usual frame and,
 * when that reads nothing, at its middle and three quarters in, as the STT
 * step does (#16). A series of 15,000 subtitles needs about a tenth of them
 * read, not all of them again.
 *
 * Kept between calls in `audio/subtitle_rescan.json`: the subtitles the
 * transcript was read from (the scan saved before), today's and every read,
 * so a dry run's scan and reads are the apply's. I/O injected.
 */
import type { TranscriptSegment } from '@videodubber/shared';

import { cjkSubtitles, readingTimeOf, rereadTimesOf, usableRead } from './burnedInTranscript.js';
import { mergeCandidates, type MergeRead } from './subtitleMerge.js';
import { PRESENCE_RULES, type SubtitlePresenceReport, type SubtitleSpan } from './subtitleCoverage.js';

/** `audio/subtitle_rescan.json`. */
export interface RescanCache {
  at: string;
  band: { y: number; h: number };
  window: { startMs: number; endMs?: number };
  /** The rules today's scan was made by. */
  rules: number;
  /** The subtitles the transcript was read from (the scan saved before this one), in its time. */
  oldEvents: SubtitleSpan[];
  /** Today's, in its time. */
  newEvents: SubtitleSpan[];
  frames: number;
  framesWithText: number;
  /** What today's subtitles read, by index; null: read, and nothing there. */
  reads: Record<string, MergeRead | null>;
}

/** One frame per time, into one file, and what the reader finds in them. */
export interface RescanDeps {
  /** Today's scan over the window, in the input's time. */
  scan(
    input: { band: { y: number; h: number }; startMs: number; endMs?: number },
    onProgress: (fraction: number) => void,
    signal: AbortSignal,
  ): Promise<{ events: SubtitleSpan[]; frames: number; framesWithText: number }>;
  cut(
    input: { band: { y: number; h: number }; timesMs: readonly number[]; outputPath: string },
    onProgress: (fraction: number) => void,
    signal: AbortSignal,
  ): Promise<{ width: number; height: number; count: number; indexOf: number[] }>;
  /** null: the subtitle reader is not installed. */
  read(
    frames: { path: string; width: number; height: number; count: number },
    onProgress: (done: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<{ index: number; text: string; confidence: number; texts?: string[] }[] | null>;
}

export type RescanStage = 'scan' | 'cut' | 'read' | 'reread';

/** Whether a kept rescan was made over this band and window, by today's rules. Pure. */
export function cacheFits(cache: RescanCache | undefined, report: Pick<SubtitlePresenceReport, 'band' | 'window'>): cache is RescanCache {
  const close = (a: number, b: number): boolean => Math.abs(a - b) < 0.002;
  return (
    cache !== undefined &&
    cache.rules === PRESENCE_RULES &&
    close(cache.band.y, report.band.y) &&
    close(cache.band.h, report.band.h) &&
    cache.window.startMs === report.window.startMs &&
    cache.window.endMs === report.window.endMs
  );
}

/**
 * Today's scan (kept, or made now) and a read of every subtitle the lines
 * may lack. Returns the cache to keep; throws when the reader is not
 * installed or a step fails.
 */
export async function rescanAndRead(args: {
  report: SubtitlePresenceReport;
  cache?: RescanCache;
  lines: readonly TranscriptSegment[];
  inputVideoPath: string;
  framesPath: string;
  sourceLanguage?: string;
  deps: RescanDeps;
  signal: AbortSignal;
  progress: (stage: RescanStage, fraction: number, counts?: { done: number; total: number }) => void;
  /** Saves the cache after each step, so a stop keeps what was done. */
  save: (cache: RescanCache) => Promise<void>;
}): Promise<RescanCache & { readNow: number }> {
  const { report, deps, signal } = args;
  const shift = report.window.startMs;
  let cache: RescanCache;
  if (cacheFits(args.cache, report)) {
    cache = args.cache;
  } else if (report.rules === PRESENCE_RULES) {
    // Read by today's rules already: nothing splits; only lines no line holds come in.
    cache = { ...base(report), oldEvents: report.events, newEvents: report.events, frames: report.frames, framesWithText: report.framesWithText, reads: {} };
  } else {
    const scanned = await deps.scan(
      { band: report.band, startMs: shift, ...(report.window.endMs !== undefined ? { endMs: report.window.endMs } : {}) },
      (f) => args.progress('scan', f),
      signal,
    );
    cache = {
      ...base(report),
      oldEvents: report.events,
      newEvents: scanned.events.map((e) => ({ startMs: e.startMs - shift, endMs: e.endMs - shift })),
      frames: scanned.frames,
      framesWithText: scanned.framesWithText,
      reads: {},
    };
    await args.save(cache);
  }

  const wanted = mergeCandidates(args.lines, cache.oldEvents, cache.newEvents);
  const asks = [...new Set([...wanted.missing, ...wanted.splits.flatMap((s) => s.parts)])]
    .filter((i) => !(String(i) in cache.reads))
    .sort((a, b) => a - b);
  let readNow = 0;
  if (asks.length > 0) {
    const found = await readAt(
      asks.map((i) => ({ i, t: readingTimeOf(cache.newEvents[i]!) + shift })),
      args,
      'read',
    );
    for (const i of asks) cache.reads[String(i)] = found.get(i) ?? null;
    readNow += asks.length;
    await args.save(cache);
    // What read nothing usable is read again at two other frames (#16), keeping the first that does.
    const cjk = cjkSubtitles(Object.values(cache.reads).filter((r): r is MergeRead => r !== null), args.sourceLanguage);
    const again = asks
      .filter((i) => !usableRead(cache.reads[String(i)] ?? undefined, cjk))
      .flatMap((i) => rereadTimesOf(cache.newEvents[i]!).map((t) => ({ i, t: t + shift })));
    if (again.length > 0) {
      const second = await readAt(again, args, 'reread');
      for (const [i, r] of second) if (!usableRead(cache.reads[String(i)] ?? undefined, cjk)) cache.reads[String(i)] = r;
      await args.save(cache);
    }
  }
  return { ...cache, readNow };
}

function base(report: SubtitlePresenceReport): Pick<RescanCache, 'at' | 'band' | 'window' | 'rules'> {
  return { at: new Date().toISOString(), band: report.band, window: report.window, rules: PRESENCE_RULES };
}

/** One frame per ask, read: the first usable read of each subtitle (else its last read). */
async function readAt(
  asks: readonly { i: number; t: number }[],
  args: Parameters<typeof rescanAndRead>[0],
  stage: 'read' | 'reread',
): Promise<Map<number, MergeRead>> {
  const { deps, signal } = args;
  const frames = await deps.cut(
    { band: args.report.band, timesMs: asks.map((a) => a.t), outputPath: args.framesPath },
    (f) => args.progress('cut', f),
    signal,
  );
  const reads = await deps.read(
    { path: args.framesPath, width: frames.width, height: frames.height, count: frames.count },
    (done, total) => args.progress(stage, total > 0 ? done / total : 1, { done, total }),
    signal,
  );
  if (reads === null) {
    throw new Error('the subtitle reader is not installed (Settings → Engines & models → Reading burned-in subtitles; MCP install_engine ocr-rapid)');
  }
  const byFrame = new Map(reads.map((r) => [r.index, r]));
  const out = new Map<number, MergeRead>();
  const cjk = cjkSubtitles(reads, args.sourceLanguage);
  asks.forEach((a, k) => {
    const r = byFrame.get(frames.indexOf[k]!);
    if (!r) return;
    const read: MergeRead = { text: r.text, confidence: r.confidence, ...(r.texts ? { texts: r.texts } : {}) };
    if (!out.has(a.i) || (!usableRead(out.get(a.i), cjk) && usableRead(read, cjk))) out.set(a.i, read);
  });
  return out;
}
