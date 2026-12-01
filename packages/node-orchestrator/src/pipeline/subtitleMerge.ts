/**
 * The subtitles a transcript lacks, added without touching what was done to
 * it (MCP `rescan_subtitles`, Orchestrator.rescanSubtitles).
 *
 * 0.28.0 tells two subtitles in the same columns apart (media-worker
 * SAME_STROKES, finding #16b): about one subtitle in ten of Tây Du Ký and
 * Trọng Sinh Thành Bọ Hung hid inside the one before it, read as that one or
 * as nothing. Transcribing those series again from the picture would find
 * them and lose what was done to their transcripts since: 13,700 speakers set
 * by their text, 955 cleaned reads, 147 inserted lines, song marks
 * (claude-dubber, 2026-12-01). So the subtitles are scanned again and only
 * what the scan adds is taken:
 *   - a subtitle no line holds becomes a line: the text read, the nearest
 *     line's speaker, marked unsure so it shows in Issues;
 *   - a line made of a subtitle the new rule splits keeps its own text and
 *     speaker on the part its text was read in, trimmed to that part; each
 *     other part becomes a line with the text read and the line's speaker,
 *     marked unsure;
 *   - a locked line, a song, a line whose text matches none of the reads, and
 *     a read that is unsure, empty, not in the source's script, or a
 *     neighbour's text again (a fade) are left alone and reported.
 * Every other line keeps every field. Pure.
 */
import type { TranscriptSegment } from '@videodubber/shared';

import { padSegmentIndex } from '../workspace/paths.js';
import { CJK, comparable, cjkSubtitles, MIN_READ_CONFIDENCE, sourceText } from './burnedInTranscript.js';
import type { SubtitleSpan } from './subtitleCoverage.js';

/** A read of one subtitle, as the subtitle reader gives it. */
export interface MergeRead {
  text: string;
  confidence: number;
  texts?: readonly string[];
}

/** A line's text matches a read from this share of characters in common (Dice). */
const SAME_TEXT = 0.5;
/** A read is already in a line when this share of its characters is there. */
const HELD_SHARE = 0.8;
/** A line made shorter than this by its neighbours is not added. */
const MIN_LINE_MS = 300;

/** What the scan found that the lines may lack: indexes into the new events. */
export interface MergeCandidates {
  /** New events no line holds (and no split owns). */
  missing: number[];
  /** An old event the new rule splits, with the new events inside it (two or more, in order). */
  splits: { old: SubtitleSpan; parts: number[] }[];
}

const overlapMs = (a: SubtitleSpan, b: SubtitleSpan): number => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
const byStart = (a: SubtitleSpan, b: SubtitleSpan): number => a.startMs - b.startMs || a.endMs - b.endMs;

/** The index of the first of `sorted` starting at `ms` or later (its length when none does). */
function firstStartingFrom(sorted: readonly SubtitleSpan[], ms: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.startMs < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The new events to read: those no line holds (4 tenths of their time under
 * a line at most), and the parts of every old event the new rule split. Both
 * lists sorted, as the scans and the transcript are. Pure.
 */
export function mergeCandidates(
  lines: readonly SubtitleSpan[],
  oldEvents: readonly SubtitleSpan[],
  newEvents: readonly SubtitleSpan[],
): MergeCandidates {
  const sortedLines = [...lines].sort(byStart);
  // Each new event's old event: the one holding half of it or more.
  const owners = new Map<number, number[]>();
  let o = 0;
  newEvents.forEach((e, i) => {
    while (o < oldEvents.length && oldEvents[o]!.endMs <= e.startMs) o += 1;
    for (let k = o; k < oldEvents.length && oldEvents[k]!.startMs < e.endMs; k++) {
      if (overlapMs(oldEvents[k]!, e) * 2 >= e.endMs - e.startMs) {
        owners.set(k, [...(owners.get(k) ?? []), i]);
        break;
      }
    }
  });
  const splits = [...owners.entries()]
    .filter(([, parts]) => parts.length >= 2)
    .sort(([a], [b]) => a - b)
    .map(([k, parts]) => ({ old: oldEvents[k]!, parts }));
  const inSplit = new Set(splits.flatMap((s) => s.parts));
  const missing: number[] = [];
  let l = 0;
  newEvents.forEach((e, i) => {
    if (inSplit.has(i)) return;
    while (l < sortedLines.length && sortedLines[l]!.endMs <= e.startMs) l += 1;
    let held = 0;
    for (let k = l; k < sortedLines.length && sortedLines[k]!.startMs < e.endMs; k++) held += overlapMs(sortedLines[k]!, e);
    if (held < 0.4 * (e.endMs - e.startMs)) missing.push(i);
  });
  return { missing, splits };
}

/** The channel badge some uploads burn into the band, as the reader reads it. */
const BADGE = [...'关注持续更新'];

function editDistance(a: readonly string[], b: readonly string[]): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length]!;
}

/** The badge and its misreads (two characters off, five or more long, holding 关 or 注) taken out. */
function withoutBadge(text: string): string {
  let chars = [...text];
  for (;;) {
    let best: { at: number; len: number; d: number } | undefined;
    for (let len = 8; len >= 5; len--) {
      for (let at = 0; at + len <= chars.length; at++) {
        const window = chars.slice(at, at + len);
        if (!window.includes('关') && !window.includes('注')) continue;
        const d = editDistance(window, BADGE);
        if (d <= 2 && (!best || d < best.d)) best = { at, len, d };
      }
    }
    if (!best) return chars.join('');
    chars = [...chars.slice(0, best.at), ...chars.slice(best.at + best.len)];
  }
}

const BRACKETS: readonly [string, string][] = [
  ['（', '）'],
  ['(', ')'],
  ['【', '】'],
  ['[', ']'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
];

/**
 * A read as a line keeps it: the channel badge, `#`, `丨` and brackets
 * without their pair taken out, as the series' own clean-up did
 * (claude-dubber, 2026-12-01). Pure.
 */
export function cleanSubtitleText(text: string): string {
  let t = withoutBadge(text.replace(/[#丨|｜]/gu, ' '));
  for (const [open, close] of BRACKETS) {
    if (t.split(open).length !== t.split(close).length) t = t.split(open).join('').split(close).join('');
  }
  return t.replace(/\s+/gu, ' ').trim();
}

/** Share of characters two texts have in common (Dice, each character as often as it is there). */
function sameText(a: string, b: string): number {
  const x = [...comparable(a)];
  const y = [...comparable(b)];
  if (x.length === 0 || y.length === 0) return 0;
  return (2 * common(x, y)) / (x.length + y.length);
}

/** Share of `part`'s characters that `whole` holds. */
function heldIn(part: string, whole: string): number {
  const x = [...comparable(part)];
  return x.length === 0 ? 0 : common(x, [...comparable(whole)]) / x.length;
}

function common(x: readonly string[], y: readonly string[]): number {
  const left = new Map<string, number>();
  for (const c of y) left.set(c, (left.get(c) ?? 0) + 1);
  let n = 0;
  for (const c of x) {
    const k = left.get(c) ?? 0;
    if (k > 0) {
      n += 1;
      left.set(c, k - 1);
    }
  }
  return n;
}

/** A line as the report shows a neighbour. */
export interface MergeLineRef {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  speakerId?: string;
}

/** A line the merge makes. */
export interface MergeChange {
  /** `added`: a subtitle no line held; `split`: the part of a split line the line did not keep. */
  kind: 'added' | 'split';
  /** Its id once merged. */
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  speakerId?: string;
  /** Where its speaker came from. */
  speakerFrom: 'split-line' | 'nearest-line' | 'none';
  /** Between two sung lines: a song too. */
  song?: true;
  /** A split: the line it came out of, by its id before the merge, and that line once merged. */
  splitFrom?: { id: string; newId: string; startMs: number; endMs: number; text: string };
  /** The lines around it once merged. */
  before?: MergeLineRef;
  after?: MergeLineRef;
  /** The series part it falls in. */
  part?: number;
}

export type MergeSkipReason = 'locked' | 'song' | 'unsure' | 'unreadable' | 'not-source-script' | 'repeat' | 'no-room';

/** A subtitle the merge left alone, and why. */
export interface MergeSkip {
  reason: MergeSkipReason;
  startMs: number;
  endMs: number;
  /** What it read, when it read anything. */
  text?: string;
  /** The line it concerns (its id before the merge). */
  lineId?: string;
  part?: number;
}

export interface SubtitleMergePlan {
  /** Every line once merged, ids in order. */
  lines: TranscriptSegment[];
  changes: MergeChange[];
  skipped: MergeSkip[];
  /** From the first line changed or made to the last (absent: nothing changes). */
  range?: { fromMs: number; toMs: number };
}

export interface SubtitleMergeInput {
  lines: readonly TranscriptSegment[];
  /** The subtitles the transcript was read from (the old scan), in its time. */
  oldEvents: readonly SubtitleSpan[];
  /** The new scan's, in its time. */
  newEvents: readonly SubtitleSpan[];
  /** What the new events read, by their index: the candidates (mergeCandidates) at least. */
  reads: ReadonlyMap<number, MergeRead>;
  sourceLanguage?: string;
  /** The series' parts in the transcript's time, to say where each change falls. */
  parts?: readonly { index: number; startMs: number; endMs: number }[];
}

type Cleaned = { ok: true; text: string } | { ok: false; skip: MergeSkipReason; text?: string };

/** The merge (see the module doc). Pure. */
export function planSubtitleMerge(input: SubtitleMergeInput): SubtitleMergePlan {
  const lines = [...input.lines].sort(byStart);
  const cjk = cjkSubtitles([...input.reads.values()], input.sourceLanguage);
  const candidates = mergeCandidates(lines, input.oldEvents, input.newEvents);
  const partOf = (ms: number): number | undefined => input.parts?.find((p) => ms >= p.startMs && ms < p.endMs)?.index;
  const skipped: MergeSkip[] = [];
  const skip = (reason: MergeSkipReason, span: SubtitleSpan, extra: { text?: string; lineId?: string } = {}): void => {
    const part = partOf(span.startMs);
    skipped.push({ reason, startMs: span.startMs, endMs: span.endMs, ...extra, ...(part !== undefined ? { part } : {}) });
  };
  const clean = (i: number): Cleaned => {
    const r = input.reads.get(i);
    if (!r || !(r.confidence >= MIN_READ_CONFIDENCE)) return { ok: false, skip: 'unreadable', ...(r?.text ? { text: r.text } : {}) };
    const text = cleanSubtitleText(sourceText(r, cjk).text);
    if (!comparable(text)) return { ok: false, skip: 'unreadable' };
    if (cjk && !CJK.test(text)) return { ok: false, skip: 'not-source-script', text };
    return { ok: true, text };
  };

  /** Lines changed in place: the split line's new span. */
  const trimmed = new Map<TranscriptSegment, SubtitleSpan>();
  /** Lines to add, with what the report says of them. */
  const made: { line: TranscriptSegment; change: Omit<MergeChange, 'id' | 'before' | 'after'>; from?: TranscriptSegment }[] = [];
  /** New events to add as missing ones once the splits are settled. */
  const missing = [...candidates.missing];

  for (const split of candidates.splits) {
    const held: TranscriptSegment[] = [];
    for (let k = Math.max(0, firstStartingFrom(lines, split.old.startMs) - 1); k < lines.length && lines[k]!.startMs < split.old.endMs; k++) {
      if (overlapMs(lines[k]!, split.old) > 0) held.push(lines[k]!);
    }
    const fixed = held.find((l) => l.locked === true || l.song === true);
    if (fixed) {
      skip(fixed.locked === true ? 'locked' : 'song', split.old, { lineId: fixed.id, text: fixed.sourceText });
      continue;
    }
    if (held.length === 0) {
      missing.push(...split.parts);
      continue;
    }
    const reads = split.parts.map((i) => ({ i, span: input.newEvents[i]!, read: clean(i) }));
    if (held.length > 1) {
      // Lines were made here by hand already: only a part none of them holds and none overlaps comes in.
      for (const p of reads) {
        if (!p.read.ok) continue;
        const text = p.read.text;
        const under = held.filter((l) => overlapMs(l, p.span) > 0);
        if (under.some((l) => sameText(l.sourceText, text) >= SAME_TEXT || heldIn(text, l.sourceText) >= HELD_SHARE)) continue;
        if (under.length === 0) missing.push(p.i);
        else skip('unsure', p.span, { text, lineId: under[0]!.id });
      }
      continue;
    }
    const line = held[0]!;
    const readable = reads.filter((p): p is typeof p & { read: { ok: true; text: string } } => p.read.ok);
    let kept: (typeof readable)[number] | undefined;
    let best = 0;
    for (const p of readable) {
      const s = sameText(line.sourceText, p.read.text);
      if (s > best) {
        best = s;
        kept = p;
      }
    }
    if (!kept || best < SAME_TEXT) {
      skip('unsure', split.old, { lineId: line.id, text: line.sourceText });
      continue;
    }
    const others = readable.filter((p) => p !== kept);
    for (const p of reads) if (!p.read.ok) skip(p.read.skip, p.span, { lineId: line.id, ...(p.read.text ? { text: p.read.text } : {}) });
    const seen = [line.sourceText];
    const adding = others.filter((p) => {
      // The same subtitle read twice (a cut of the picture behind it split it), or text the line holds already.
      if (seen.some((t) => sameText(t, p.read.text) >= 0.8 || heldIn(p.read.text, t) >= HELD_SHARE)) {
        skip('repeat', p.span, { lineId: line.id, text: p.read.text });
        return false;
      }
      seen.push(p.read.text);
      return true;
    });
    if (adding.length === 0) continue;
    // The line on its own subtitle: its start kept on the first part, its end at
    // that subtitle's. A line whose time does not fit its subtitle (moved onto
    // the speech: 猴哥师弟 started 100 ms after its subtitle ended, Tây Du Ký
    // 4:22:53) cannot say which part is whose: left alone, reported.
    const first = split.parts[0] === kept.i;
    const keptSpan = {
      startMs: first ? line.startMs : Math.max(line.startMs, kept.span.startMs),
      endMs: Math.min(line.endMs, kept.span.endMs),
    };
    if (keptSpan.endMs - keptSpan.startMs < MIN_LINE_MS) {
      skip('unsure', split.old, { lineId: line.id, text: line.sourceText });
      continue;
    }
    trimmed.set(line, keptSpan);
    for (const p of adding) {
      made.push({
        line: {
          id: '',
          index: 0,
          startMs: p.span.startMs,
          endMs: p.span.endMs,
          sourceText: p.read.text,
          ...(line.speakerId ? { speakerId: line.speakerId } : {}),
          speakerLowConfidence: true,
        },
        change: {
          kind: 'split',
          startMs: p.span.startMs,
          endMs: p.span.endMs,
          text: p.read.text,
          ...(line.speakerId ? { speakerId: line.speakerId } : {}),
          speakerFrom: line.speakerId ? 'split-line' : 'none',
        },
        from: line,
      });
    }
  }

  // The lines as they stand once the splits are made: what a missing subtitle sits between.
  const settled = (): TranscriptSegment[] =>
    [...lines.map((l) => (trimmed.has(l) ? { ...l, ...trimmed.get(l)! } : l)), ...made.map((m) => m.line)].sort(byStart);
  const around = settled();
  for (const i of [...new Set(missing)].sort((a, b) => input.newEvents[a]!.startMs - input.newEvents[b]!.startMs)) {
    const span = input.newEvents[i]!;
    const read = clean(i);
    if (!read.ok) {
      skip(read.skip, span, read.text ? { text: read.text } : {});
      continue;
    }
    const at = firstStartingFrom(around, span.startMs);
    const prev = around[at - 1];
    const next = around[at];
    if ([prev, next].some((n) => n && (sameText(n.sourceText, read.text) >= 0.8 || heldIn(read.text, n.sourceText) >= HELD_SHARE))) {
      skip('repeat', span, { text: read.text });
      continue;
    }
    const startMs = Math.max(span.startMs, prev?.endMs ?? 0);
    const endMs = Math.min(span.endMs, next?.startMs ?? Number.POSITIVE_INFINITY);
    if (endMs - startMs < MIN_LINE_MS) {
      skip('no-room', span, { text: read.text });
      continue;
    }
    const gapBefore = prev ? startMs - prev.endMs : Number.POSITIVE_INFINITY;
    const gapAfter = next ? next.startMs - endMs : Number.POSITIVE_INFINITY;
    const nearest = gapBefore <= gapAfter ? prev : next;
    const song = prev?.song === true && next?.song === true;
    const line: TranscriptSegment = {
      id: '',
      index: 0,
      startMs,
      endMs,
      sourceText: read.text,
      ...(nearest?.speakerId ? { speakerId: nearest.speakerId } : {}),
      speakerLowConfidence: true,
      ...(song ? { song: true } : {}),
    };
    made.push({
      line,
      change: {
        kind: 'added',
        startMs,
        endMs,
        text: read.text,
        ...(nearest?.speakerId ? { speakerId: nearest.speakerId } : {}),
        speakerFrom: nearest?.speakerId ? 'nearest-line' : 'none',
        ...(song ? { song: true as const } : {}),
      },
    });
    around.splice(firstStartingFrom(around, line.startMs), 0, line);
  }

  // Every made line between the lines around it once merged, in time order.
  // One a neighbour already says is a repeat: the new scan can cut where the
  // old one did not, and a part then reaches into a subtitle a line holds
  // already (是渡人还是戏人, Tây Du Ký 0:25; 17 of its 1,788 changes). One that
  // reaches into its neighbour is trimmed to fit (受了因果, 200 ms into 若他不离),
  // and dropped when less than MIN_LINE_MS is left. Nothing made may overlap:
  // the write refuses the whole merge on one overlap.
  const dropped = new Set<(typeof made)[number]>();
  const arrangement = settled();
  for (const m of [...made].sort((a, b) => byStart(a.line, b.line))) {
    const k = arrangement.indexOf(m.line);
    const prev = arrangement[k - 1];
    const next = arrangement[k + 1];
    const drop = (reason: MergeSkipReason): void => {
      dropped.add(m);
      arrangement.splice(k, 1);
      skip(reason, { startMs: m.change.startMs, endMs: m.change.endMs }, { text: m.line.sourceText, ...(m.from ? { lineId: m.from.id } : {}) });
    };
    if ([prev, next].some((n) => n && (sameText(n.sourceText, m.line.sourceText) >= 0.8 || heldIn(m.line.sourceText, n.sourceText) >= HELD_SHARE))) {
      drop('repeat');
      continue;
    }
    const startMs = Math.max(m.line.startMs, prev?.endMs ?? 0);
    const endMs = Math.min(m.line.endMs, next?.startMs ?? Number.POSITIVE_INFINITY);
    if (endMs - startMs < MIN_LINE_MS) {
      drop('no-room');
      continue;
    }
    m.line.startMs = startMs;
    m.line.endMs = endMs;
    m.change.startMs = startMs;
    m.change.endMs = endMs;
  }
  for (let i = made.length - 1; i >= 0; i--) if (dropped.has(made[i]!)) made.splice(i, 1);
  // A split line none of whose parts came in keeps its own time.
  for (const l of [...trimmed.keys()]) if (!made.some((m) => m.from === l)) trimmed.delete(l);

  if (made.length === 0) return { lines: input.lines.map((l) => ({ ...l })), changes: [], skipped: skipped.sort(byStart) };
  // Every line once merged: each existing one as it was (trimmed when split), ids in order.
  const merged = settled();
  const order = new Map<TranscriptSegment, number>();
  const renumbered = merged.map((l, k) => {
    const out = { ...l, index: k, id: `seg_${padSegmentIndex(k + 1)}` };
    order.set(l, k);
    return out;
  });
  const ref = (k: number): MergeLineRef | undefined => {
    const l = renumbered[k];
    return l ? { id: l.id, startMs: l.startMs, endMs: l.endMs, text: l.sourceText, ...(l.speakerId ? { speakerId: l.speakerId } : {}) } : undefined;
  };
  const changes: MergeChange[] = made
    .map((m) => {
      const k = order.get(m.line)!;
      const before = ref(k - 1);
      const after = ref(k + 1);
      const part = partOf(m.line.startMs);
      const from = m.from ? renumbered[merged.findIndex((l) => l.id === m.from!.id && l.sourceText === m.from!.sourceText)] : undefined;
      return {
        ...m.change,
        id: renumbered[k]!.id,
        ...(from ? { splitFrom: { id: m.from!.id, newId: from.id, startMs: from.startMs, endMs: from.endMs, text: from.sourceText } } : {}),
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        ...(part !== undefined ? { part } : {}),
      };
    })
    .sort(byStart);
  const touched = [...made.map((m) => m.line), ...[...trimmed.keys()]];
  return {
    lines: renumbered,
    changes,
    skipped: skipped.sort(byStart),
    range: { fromMs: Math.min(...touched.map((l) => l.startMs)), toMs: Math.max(...touched.map((l) => l.endMs)) },
  };
}
