/**
 * The video's own burned-in subtitles as its transcript
 * (settings.useBurnedInSubtitles).
 *
 * The subtitle check already knows when each subtitle is on screen
 * (subtitleCoverage.ts, from the media worker's presence scan). One frame
 * inside each is cut from the band (media-worker readBandFrames) and read as
 * text by the subtitle reader (the ocr-rapid pack, providers/ocr/); each
 * subtitle becomes a line, timed by when it shows. The subtitles are the
 * script: 《反相之地》's speech-to-text heard 反向之地 where every file name and
 * subtitle says 反相之地, and lost ~780 lines its subtitles showed
 * (claude-dubber, 2026-11-25). Pure.
 */
import type { TranscriptSegment } from '@videodubber/shared';
import { padSegmentIndex } from '../workspace/paths.js';
import type { SpeechRegion } from './segmentTiming.js';
import type { SubtitleSpan } from './subtitleCoverage.js';

/** Fewer subtitles on screen (or read) than this: the band is not the dialogue's, speech-to-text runs. */
export const MIN_SUBTITLES = 10;
/** A read this unsure is no line: the band showed something that is not a subtitle (a sign, scenery). */
export const MIN_READ_CONFIDENCE = 0.6;
/** At least this share of the subtitles must be readable, or speech-to-text runs. */
export const MIN_READ_SHARE = 0.3;
/** Two subtitles in a row that say the same this close together are one line (a flicker split it). */
const SAME_LINE_GAP_MS = 600;

/**
 * Where in a subtitle its frame is read: 40 % in, away from a fade at either
 * edge, and at least a frame (200 ms) from each edge when it is long enough.
 * Pure.
 */
export function readingTimeOf(e: SubtitleSpan): number {
  const len = Math.max(0, e.endMs - e.startMs);
  return Math.round(e.startMs + Math.max(Math.min(200, len / 2), Math.min(0.4 * len, len - 200)));
}

/**
 * Where a subtitle read empty or unsure is read again: its middle, then three
 * quarters in, each a frame (200 ms) or more from where it was read, from the
 * other and from its edges. 314 of the 1,082 empty reads of five series held a
 * sharp subtitle at their middle frame (claude-dubber, 2026-12-01, #16). A
 * subtitle too short for another frame gets none. Pure.
 */
export function rereadTimesOf(e: SubtitleSpan): number[] {
  const len = Math.max(0, e.endMs - e.startMs);
  const first = readingTimeOf(e);
  const out: number[] = [];
  for (const share of [0.5, 0.75]) {
    const t = Math.round(e.startMs + share * len);
    const inside = t - e.startMs >= 200 && e.endMs - t >= 200;
    if (inside && Math.abs(t - first) >= 200 && out.every((o) => Math.abs(o - t) >= 200)) out.push(t);
  }
  return out;
}

/** Text as compared: width, spaces and punctuation aside ("快 快跑！" is "快快跑!"). */
export const comparable = (text: string): string => text.normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '');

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

/** Brackets and quotes, opening then closing: one without its pair is the reader's. */
const BRACKETS: readonly [string, string][] = [
  ['（', '）'],
  ['(', ')'],
  ['【', '】'],
  ['[', ']'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['“', '”'],
  ['‘', '’'],
];
const OPENING = new Set(BRACKETS.map(([open]) => open));
const CLOSING = new Map(BRACKETS.map(([open, close]) => [close, open]));
/** What a line may end with: a question or an exclamation. */
const ENDING = new Set(['？', '！', '?', '!']);
const MARK = /[\s\p{P}\p{S}]/u;

/**
 * A read as a line keeps it, as the series' own clean-up did (claude-dubber,
 * 2026-12-01): the channel badge, `#`, `丨` and brackets or quotes without
 * their pair taken out, and the marks at its edges, strokes of the frame
 * before or after ("、念卷经文", "根本撑不了多久，，，": 66 of the 1,753 lines
 * the rescan added to two series). A line may still end with ？ or ！ (each
 * once in a row), and brackets or quotes around words stay. Letters and
 * digits stay: "获得进化点1" and "鳄金龟x5" are lines. Pure.
 */
export function cleanSubtitleText(text: string): string {
  let t = withoutBadge(text.replace(/[#丨|｜]/gu, ' '));
  for (const [open, close] of BRACKETS) {
    if (t.split(open).length !== t.split(close).length) t = t.split(open).join('').split(close).join('');
  }
  const chars = [...t.replace(/\s+/gu, ' ').trim()];
  let from = 0;
  while (from < chars.length && MARK.test(chars[from]!) && !OPENING.has(chars[from]!)) from += 1;
  let to = chars.length;
  while (to > from && MARK.test(chars[to - 1]!)) to -= 1;
  const body = chars.slice(from, to);
  const tail: string[] = [];
  for (const c of chars.slice(to)) {
    const kept = ENDING.has(c) || (CLOSING.has(c) && body.includes(CLOSING.get(c)!));
    if (kept && tail[tail.length - 1] !== c) tail.push(c);
  }
  return [...body, ...tail].join('').trim();
}

/** A subtitle's read as the lines take it. */
type Read = { text: string; confidence: number; texts?: readonly string[] };

/** A read that makes a line: there, sure enough, and with text in the source's own rows once cleaned. The one rule. Pure. */
export function usableRead(r: Read | undefined, cjk: boolean, min = MIN_READ_CONFIDENCE): r is Read {
  return r !== undefined && r.confidence >= min && comparable(cleanSubtitleText(sourceText(r, cjk).text)) !== '';
}

/** The subtitles whose read makes no line ({@link usableRead}), by index. Pure. */
export function unreadableEvents(reads: readonly (Read | undefined)[], opts: { minConfidence?: number; sourceLanguage?: string } = {}): number[] {
  const cjk = cjkSubtitles(reads, opts.sourceLanguage);
  return reads.flatMap((r, i) => (usableRead(r, cjk, opts.minConfidence) ? [] : [i]));
}

/**
 * The subtitles the coverage check counts after an edit: all of them, or,
 * when the transcript is the subtitles themselves (the project reads them and
 * its saved reads made the transcript, as the STT step decides), only those a
 * read found text in ({@link readableEvents}). Pure.
 */
export function coverageEventsFor<T extends SubtitleSpan>(
  events: readonly T[],
  reads: readonly (Read | null | undefined)[] | undefined,
  settings: { useBurnedInSubtitles?: boolean; sourceLanguage?: string },
): T[] {
  if (settings.useBurnedInSubtitles !== true || !reads || reads.length !== events.length) return [...events];
  const read = reads.map((r) => r ?? undefined);
  const opts = settings.sourceLanguage ? { sourceLanguage: settings.sourceLanguage } : {};
  if (!enoughRead(linesFromSubtitles(events, read, opts), events.length)) return [...events];
  return readableEvents(events, read, opts);
}

/**
 * The subtitles a read found text in, when the transcript is the subtitles
 * themselves: what "subtitles without a line" may count. Of Tây Du Ký's 449
 * empty reads, 302 had no subtitle at all, and counted they made the warning
 * mostly empty screens (#16). The events as they are when the reads do not
 * match them. Pure.
 */
export function readableEvents<T extends SubtitleSpan>(
  events: readonly T[],
  reads: readonly (Read | undefined)[],
  opts: { minConfidence?: number; sourceLanguage?: string } = {},
): T[] {
  if (reads.length !== events.length) return [...events];
  const unreadable = new Set(unreadableEvents(reads, opts));
  return events.filter((_, i) => !unreadable.has(i));
}

/** What reading the subtitles gave. */
export interface BurnedInLines {
  lines: TranscriptSegment[];
  /** Subtitles that read as text. */
  read: number;
  /** Subtitles that did not (no text, too unsure). */
  unreadable: number;
  /** Repeats of the subtitle before joined into its line. */
  merged: number;
  /** Bilingual subtitles whose rows in another script (the translation) were left out. */
  translationRows: number;
}

/** Chinese, Japanese and Korean writing. */
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Whether the subtitles are in Chinese, Japanese or Korean: the project's
 * source language says so, or, when it is "auto", most of what was read is
 * in those scripts. Pure.
 */
export function cjkSubtitles(reads: readonly ({ text: string } | undefined)[], sourceLanguage?: string): boolean {
  const lang = (sourceLanguage ?? '').toLowerCase();
  if (lang && lang !== 'auto') return /^(zh|ja|ko|yue|cmn|wuu)\b/.test(lang);
  const texts = reads.filter((r): r is { text: string } => !!r?.text.trim());
  return texts.length > 0 && texts.filter((r) => CJK.test(r.text)).length * 2 > texts.length;
}

/**
 * What a subtitle says in the source's own language. A bilingual subtitle is
 * two rows in two scripts (Chinese above English): read as one line, 3,576
 * lines of Phong Thủy Thiên Sư said both, "竹子长成这么一大片 Bamboo grows into
 * such a large area" (claude-dubber, 2026-11-27). For Chinese, Japanese or
 * Korean subtitles, the rows in those scripts are kept and the others left
 * out; a row mixing them ("这是 iPhone 15") is kept whole. Pure.
 */
export function sourceText(read: { text: string; texts?: readonly string[] }, cjk: boolean): { text: string; dropped: boolean } {
  const rows = read.texts ?? [];
  if (!cjk || rows.length < 2) return { text: read.text, dropped: false };
  const own = rows.filter((r) => CJK.test(r));
  return own.length > 0 && own.length < rows.length ? { text: own.join(' '), dropped: true } : { text: read.text, dropped: false };
}

/**
 * The lines the subtitles make: `reads[i]` is what subtitle `events[i]` says
 * (undefined: not read). Unreadable ones are left out; a subtitle saying what
 * the one before it said, right after it, extends that line. A bilingual
 * subtitle keeps the source's rows only ({@link sourceText}). Pure.
 */
export function linesFromSubtitles(
  events: readonly SubtitleSpan[],
  reads: readonly ({ text: string; confidence: number; texts?: readonly string[] } | undefined)[],
  opts: { minConfidence?: number; sourceLanguage?: string } = {},
): BurnedInLines {
  const min = opts.minConfidence ?? MIN_READ_CONFIDENCE;
  const cjk = cjkSubtitles(reads, opts.sourceLanguage);
  const out: { startMs: number; endMs: number; text: string }[] = [];
  let read = 0;
  let unreadable = 0;
  let merged = 0;
  let translationRows = 0;
  events.forEach((e, i) => {
    const r = reads[i];
    if (!usableRead(r, cjk, min)) {
      unreadable += 1;
      return;
    }
    const own = sourceText(r, cjk);
    // Cleaned as a person cleaned 955 lines of Tây Du Ký by hand (cleanSubtitleText).
    const text = cleanSubtitleText(own.text);
    read += 1;
    if (own.dropped) translationRows += 1;
    const last = out[out.length - 1];
    if (last && e.startMs - last.endMs <= SAME_LINE_GAP_MS && comparable(last.text) === comparable(text)) {
      last.endMs = Math.max(last.endMs, e.endMs);
      merged += 1;
      return;
    }
    out.push({ startMs: e.startMs, endMs: e.endMs, text });
  });
  const lines: TranscriptSegment[] = out.map((l, k) => ({
    id: `seg_${padSegmentIndex(k + 1)}`,
    index: k,
    startMs: l.startMs,
    endMs: l.endMs,
    sourceText: l.text,
  }));
  return { lines, read, unreadable, merged, translationRows };
}

/** Whether what was read is enough to be the transcript (else speech-to-text runs). Pure. */
export function enoughRead(result: Pick<BurnedInLines, 'lines'>, subtitles: number): boolean {
  return result.lines.length >= Math.max(MIN_SUBTITLES, MIN_READ_SHARE * subtitles);
}

// ---- Speech the subtitles leave out ------------------------------------------

/** A stretch with no line from the subtitles at least this long is looked at for speech... */
export const SUBTITLE_GAP_MIN_MS = 30_000;
/** ...and transcribed by speech-to-text when the speech map hears this much in it. */
export const SUBTITLE_GAP_MIN_SPEECH_MS = 12_000;

/** One stretch the subtitles leave without a line, with the speech heard in it. */
export interface SubtitleGap {
  fromMs: number;
  toMs: number;
  speechMs: number;
}

/**
 * The stretches the subtitles leave without a line where the speech map
 * hears speech: a source burns no subtitles there (a scene, a part, a whole
 * episode), or they could not be read. Phong Thủy Thiên Sư had 36 such
 * stretches over 45 s, 64 minutes in all; part 17 lost a 6-minute one with
 * 151 spoken lines, put back by hand (claude-dubber, 2026-11-28). Pure.
 */
export function subtitleGaps(
  lines: readonly { startMs: number; endMs: number }[],
  regions: readonly SpeechRegion[],
  endMs: number,
  opts: { minGapMs?: number; minSpeechMs?: number } = {},
): SubtitleGap[] {
  const minGap = opts.minGapMs ?? SUBTITLE_GAP_MIN_MS;
  const minSpeech = opts.minSpeechMs ?? SUBTITLE_GAP_MIN_SPEECH_MS;
  const speechIn = (from: number, to: number): number =>
    regions.reduce((ms, r) => ms + Math.max(0, Math.min(to, r.endMs) - Math.max(from, r.startMs)), 0);
  const gaps: SubtitleGap[] = [];
  const consider = (from: number, to: number): void => {
    if (to - from < minGap) return;
    const speechMs = speechIn(from, to);
    if (speechMs >= minSpeech) gaps.push({ fromMs: from, toMs: to, speechMs });
  };
  let cursor = 0;
  for (const l of [...lines].sort((a, b) => a.startMs - b.startMs)) {
    consider(cursor, Math.min(l.startMs, endMs));
    cursor = Math.max(cursor, l.endMs);
  }
  consider(cursor, endMs);
  return gaps;
}

/**
 * A stretch cut into windows of at most `maxMs` for speech-to-text, each cut
 * in the longest pause the speech map has in the minute before it, so no
 * line is cut in two. Pure.
 */
export function gapWindows(gap: { fromMs: number; toMs: number }, regions: readonly SpeechRegion[], maxMs: number): { fromMs: number; toMs: number }[] {
  const sorted = [...regions].filter((r) => r.endMs > gap.fromMs && r.startMs < gap.toMs).sort((a, b) => a.startMs - b.startMs);
  const windows: { fromMs: number; toMs: number }[] = [];
  let from = gap.fromMs;
  while (gap.toMs - from > maxMs) {
    const limit = from + maxMs;
    let cut = limit;
    let widest = 0;
    for (let i = 0; i + 1 < sorted.length; i++) {
      const pauseFrom = sorted[i]!.endMs;
      const pauseTo = sorted[i + 1]!.startMs;
      if (pauseTo <= pauseFrom || pauseTo < limit - 60_000 || pauseFrom > limit) continue;
      const width = Math.min(pauseTo, limit) - Math.max(pauseFrom, limit - 60_000);
      if (width > widest) {
        widest = width;
        cut = Math.round((Math.max(pauseFrom, limit - 60_000) + Math.min(pauseTo, limit)) / 2);
      }
    }
    windows.push({ fromMs: from, toMs: cut });
    from = cut;
  }
  windows.push({ fromMs: from, toMs: gap.toMs });
  return windows;
}

/** A line said this many times or more in a row, in a stretch without subtitles, is speech-to-text making it up. */
export const GAP_REPEAT_RUN = 3;

/**
 * What speech-to-text heard in a stretch without subtitles, less what it
 * makes up there: a line with no speech under it (music, effects), and a
 * line written again and again. Over a song Whisper wrote one line twenty
 * times, and the loop check kept some of them as "heard again" (Phong Thủy
 * Thiên Sư, 2026-11-28). A run keeps its first line, marked for review
 * (`loopSuspect`, "LOOP?"). Pure.
 */
export function keepHeardInGap(
  heard: readonly TranscriptSegment[],
  inSilence?: (fromMs: number, toMs: number) => boolean,
): { lines: TranscriptSegment[]; silent: number; repeats: number } {
  const spoken = inSilence ? heard.filter((l) => !inSilence(l.startMs, l.endMs)) : [...heard];
  const lines: TranscriptSegment[] = [];
  let repeats = 0;
  for (let i = 0; i < spoken.length; ) {
    const same = comparable(spoken[i]!.sourceText);
    let j = i + 1;
    while (j < spoken.length && same !== '' && comparable(spoken[j]!.sourceText) === same) j++;
    if (j - i >= GAP_REPEAT_RUN) {
      lines.push({ ...spoken[i]!, loopSuspect: true });
      repeats += j - i - 1;
    } else {
      lines.push(...spoken.slice(i, j));
    }
    i = j;
  }
  return { lines, silent: heard.length - spoken.length, repeats };
}

/** The subtitles' lines with what speech-to-text heard between them, in time order and numbered again. Pure. */
export function withGapLines(read: readonly TranscriptSegment[], heard: readonly TranscriptSegment[]): TranscriptSegment[] {
  return [...read, ...heard]
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
    .map((l, k) => ({ ...l, id: `seg_${padSegmentIndex(k + 1)}`, index: k }));
}
