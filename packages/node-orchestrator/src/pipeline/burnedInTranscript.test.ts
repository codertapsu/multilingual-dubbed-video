import { describe, expect, it } from 'vitest';

import {
  cjkSubtitles,
  coverageEventsFor,
  enoughRead,
  gapWindows,
  keepHeardInGap,
  linesFromSubtitles,
  readableEvents,
  readingTimeOf,
  rereadTimesOf,
  sourceText,
  subtitleGaps,
  unreadableEvents,
  withGapLines,
} from './burnedInTranscript.js';

const ev = (startMs: number, endMs: number) => ({ startMs, endMs });
const said = (text: string, confidence = 0.95) => ({ text, confidence });

describe('a subtitle read empty is read again before it is dropped (claude-dubber, 2026-12-01, #16)', () => {
  it('at its middle and three quarters in, a frame or more from the first read and the edges', () => {
    // 2 s: read at 40 % (800 ms), again at 1000 and 1500 ms.
    expect(rereadTimesOf(ev(10_000, 12_000))).toEqual([11_000, 11_500]);
    // 1 s: read at 400 ms; its middle is one frame from that, so only 750 ms.
    expect(rereadTimesOf(ev(10_000, 11_000))).toEqual([10_750]);
    // 400 ms: read at its middle; no other frame fits.
    expect(rereadTimesOf(ev(10_000, 10_400))).toEqual([]);
  });

  it('by the one rule that drops a line: no read, unsure, or no text in the source rows', () => {
    const reads = [said('潘博文是我哥'), undefined, said('', 0.95), said('别松', 0.3), said('???'), said('快跑')];
    expect(unreadableEvents(reads, { sourceLanguage: 'zh-CN' })).toEqual([1, 2, 3, 4]);
    expect(linesFromSubtitles(reads.map((_, i) => ev(i * 2000, i * 2000 + 1500)), reads).unreadable).toBe(4);
  });

  it('counts, as subtitles without a line, only those a read found text in when they are the transcript', () => {
    const events = Array.from({ length: 12 }, (_, i) => ev(i * 2000, i * 2000 + 1500));
    const reads = events.map((_, i) => (i === 4 ? null : said(`第${i}句`)));
    expect(readableEvents(events, reads.map((r) => r ?? undefined))).toHaveLength(11);
    expect(coverageEventsFor(events, reads, { useBurnedInSubtitles: true, sourceLanguage: 'zh-CN' })).toHaveLength(11);
    // Not the transcript: every subtitle counts (speech the subtitles show).
    expect(coverageEventsFor(events, reads, { useBurnedInSubtitles: false })).toHaveLength(12);
    expect(coverageEventsFor(events, undefined, { useBurnedInSubtitles: true })).toHaveLength(12);
    // Too few read to be the transcript (speech-to-text made it): every subtitle counts.
    const mostlyEmpty = events.map((_, i) => (i < 2 ? said(`第${i}句`) : null));
    expect(coverageEventsFor(events, mostlyEmpty, { useBurnedInSubtitles: true })).toHaveLength(12);
  });
});

describe('the video\'s own subtitles as its transcript (claude-dubber A3)', () => {
  it('reads each subtitle 40 % in, away from a fade, and a short one in its middle', () => {
    expect(readingTimeOf(ev(10_000, 12_000))).toBe(10_800);
    expect(readingTimeOf(ev(10_000, 10_400))).toBe(10_200);
    expect(readingTimeOf(ev(10_000, 10_300))).toBe(10_150);
  });

  it('one line per subtitle read, timed by when it shows, numbered as speech-to-text numbers them', () => {
    const out = linesFromSubtitles([ev(1000, 2500), ev(3000, 4200)], [said('大家小点声 后面有东西！'), said('快 快跑')]);
    expect(out.lines).toEqual([
      { id: 'seg_0001', index: 0, startMs: 1000, endMs: 2500, sourceText: '大家小点声 后面有东西！' },
      { id: 'seg_0002', index: 1, startMs: 3000, endMs: 4200, sourceText: '快 快跑' },
    ]);
    expect(out).toMatchObject({ read: 2, unreadable: 0, merged: 0 });
  });

  it('leaves out what could not be read, and joins a subtitle split by a flicker', () => {
    const events = [ev(0, 1000), ev(1200, 2000), ev(2100, 3000), ev(5000, 6000), ev(6100, 7000)];
    const reads = [said('潘博文是我哥'), said('潘博文是我哥！'), undefined, said('???', 0.95), said('别松', 0.3)];
    const out = linesFromSubtitles(events, reads);
    expect(out.lines.map((l) => [l.startMs, l.endMs, l.sourceText])).toEqual([[0, 2000, '潘博文是我哥']]);
    expect(out).toMatchObject({ read: 2, unreadable: 3, merged: 1 });
  });

  it('cleans each read as a person cleaned 955 lines of Tây Du Ký: badge, #, marks at the edges', () => {
    const events = [ev(0, 1000), ev(1200, 2000), ev(2200, 3000), ev(3200, 4000)];
    const reads = [said('关注持续更新 你可愿西行#'), said('、念卷经文，，'), said('关注持续更新'), said('谁？')];
    const out = linesFromSubtitles(events, reads);
    expect(out.lines.map((l) => l.sourceText)).toEqual(['你可愿西行', '念卷经文', '谁？']);
    // The badge alone makes no line.
    expect(out).toMatchObject({ read: 3, unreadable: 1 });
  });

  it('the same words far apart are two lines', () => {
    const out = linesFromSubtitles([ev(0, 1000), ev(5000, 6000)], [said('快跑'), said('快跑')]);
    expect(out.lines).toHaveLength(2);
  });

  it('is the transcript only when enough of it was read', () => {
    const lines = (n: number) => ({ lines: Array.from({ length: n }, () => ({}) as never) });
    expect(enoughRead(lines(9), 10)).toBe(false); // fewer than ten lines
    expect(enoughRead(lines(29), 100)).toBe(false); // under 30 % of the subtitles
    expect(enoughRead(lines(30), 100)).toBe(true);
  });

  it("keeps a bilingual subtitle's own rows: Chinese above English read as one line (Phong Thủy Thiên Sư, 2026-11-27)", () => {
    const both = { text: '竹子长成这么一大片 Bamboo grows into such a large area', confidence: 0.93, texts: ['竹子长成这么一大片', 'Bamboo grows into such a large area'] };
    const out = linesFromSubtitles([ev(1000, 2500), ev(3000, 4200), ev(5000, 6000)], [both, said('快 快跑'), { ...said('这是 iPhone 15'), texts: ['这是 iPhone 15'] }], {
      sourceLanguage: 'zh',
    });
    expect(out.lines.map((l) => l.sourceText)).toEqual(['竹子长成这么一大片', '快 快跑', '这是 iPhone 15']);
    expect(out.translationRows).toBe(1);
    // English above Chinese is the same; two Chinese rows (a two-line subtitle) stay together.
    expect(sourceText({ text: 'x', texts: ['Go now', '快走'] }, true)).toEqual({ text: '快走', dropped: true });
    expect(sourceText({ text: '大家小点声 后面有东西', texts: ['大家小点声', '后面有东西'] }, true)).toEqual({ text: '大家小点声 后面有东西', dropped: false });
    // An English source keeps its rows, and a read saved without them is as it was.
    expect(sourceText(both, false).text).toBe(both.text);
    expect(sourceText({ text: both.text }, true).text).toBe(both.text);
  });

  it('knows Chinese, Japanese and Korean subtitles from the source language, or from what was read when it is "auto"', () => {
    expect(cjkSubtitles([], 'zh-CN')).toBe(true);
    expect(cjkSubtitles([], 'ja')).toBe(true);
    expect(cjkSubtitles([], 'en')).toBe(false);
    expect(cjkSubtitles([said('快跑'), said('别松'), said('OK')], 'auto')).toBe(true);
    expect(cjkSubtitles([said('Run'), said('Now'), said('快跑')], undefined)).toBe(false);
  });
});

describe('speech the subtitles leave without a line (Phong Thủy Thiên Sư, claude-dubber 2026-11-28)', () => {
  const line = (startMs: number, endMs: number, sourceText = 'x', id = 'seg_0001') => ({ id, index: 0, startMs, endMs, sourceText });

  it('finds the long stretches with no line where the speech map hears enough speech, the head and the tail too', () => {
    const lines = [line(40_000, 42_000), line(43_000, 45_000), line(120_000, 122_000)];
    const regions = [ev(5_000, 30_000), ev(50_000, 90_000), ev(125_000, 128_000)];
    // 0–40 s: 25 s of speech. 45–120 s: 40 s. 122–180 s: only 3 s, not enough.
    expect(subtitleGaps(lines, regions, 180_000)).toEqual([
      { fromMs: 0, toMs: 40_000, speechMs: 25_000 },
      { fromMs: 45_000, toMs: 120_000, speechMs: 40_000 },
    ]);
    // A short pause between subtitles is never looked at, whatever it holds.
    expect(subtitleGaps([line(0, 1000), line(20_000, 21_000)], [ev(0, 21_000)], 21_000)).toEqual([]);
  });

  it('cuts a long stretch in the widest pause of the minute before each limit', () => {
    const regions = [ev(0, 540_000), ev(545_000, 600_000), ev(600_500, 1_000_000)];
    expect(gapWindows({ fromMs: 0, toMs: 1_000_000 }, regions, 600_000)).toEqual([
      { fromMs: 0, toMs: 542_500 },
      { fromMs: 542_500, toMs: 1_000_000 },
    ]);
    // No pause at all: cut at the limit.
    expect(gapWindows({ fromMs: 0, toMs: 700_000 }, [ev(0, 700_000)], 600_000)).toEqual([
      { fromMs: 0, toMs: 600_000 },
      { fromMs: 600_000, toMs: 700_000 },
    ]);
    expect(gapWindows({ fromMs: 5_000, toMs: 90_000 }, [], 600_000)).toEqual([{ fromMs: 5_000, toMs: 90_000 }]);
  });

  it('leaves out lines over no speech, and a line written again and again keeps only its first, marked for review', () => {
    const heard = [
      line(0, 2000, '你来了'),
      line(10_000, 12_000, '字幕由某某提供'),
      ...Array.from({ length: 5 }, (_, k) => line(20_000 + k * 3000, 22_000 + k * 3000, '我爱你 我爱你')),
      line(40_000, 42_000, '走吧'),
    ];
    const silentAt = (from: number) => from >= 9_000 && from < 13_000;
    const out = keepHeardInGap(heard, (from) => silentAt(from));
    expect(out.lines.map((l) => [l.sourceText, l.loopSuspect ?? false])).toEqual([
      ['你来了', false],
      ['我爱你 我爱你', true],
      ['走吧', false],
    ]);
    expect(out).toMatchObject({ silent: 1, repeats: 4 });
    // Twice is speech: "走吧！走吧！" is said.
    expect(keepHeardInGap([line(0, 1000, '走吧'), line(1000, 2000, '走吧！')]).lines).toHaveLength(2);
  });

  it('merges the heard lines into the subtitles\' lines in time order, numbered again', () => {
    const merged = withGapLines([line(0, 1000, 'a', 'seg_0001'), line(90_000, 91_000, 'c', 'seg_0002')], [line(40_000, 41_000, 'b', 'seg_0001')]);
    expect(merged.map((l) => [l.id, l.index, l.sourceText])).toEqual([
      ['seg_0001', 0, 'a'],
      ['seg_0002', 1, 'b'],
      ['seg_0003', 2, 'c'],
    ]);
  });
});
