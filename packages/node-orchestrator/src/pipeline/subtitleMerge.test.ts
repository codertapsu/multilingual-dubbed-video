import { describe, expect, it } from 'vitest';
import type { TranscriptSegment } from '@videodubber/shared';

import { cleanSubtitleText, mergeCandidates, planSubtitleMerge, type MergeRead } from './subtitleMerge.js';

const line = (id: string, startMs: number, endMs: number, sourceText: string, more: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id,
  index: Number(id.slice(4)) - 1,
  startMs,
  endMs,
  sourceText,
  ...more,
});
const ev = (startMs: number, endMs: number) => ({ startMs, endMs });
const read = (text: string, confidence = 0.99): MergeRead => ({ text, confidence });
const reads = (entries: [number, MergeRead][]) => new Map(entries);

describe('the subtitles the scan adds', () => {
  it('reads only the subtitles no line holds and the parts of a split one', () => {
    const lines = [line('seg_0001', 0, 1000, 'a'), line('seg_0002', 1200, 4000, 'b')];
    const oldEvents = [ev(0, 1000), ev(1200, 4000), ev(6000, 7000)];
    const newEvents = [ev(0, 1000), ev(1200, 2400), ev(2600, 4000), ev(6000, 7000)];
    expect(mergeCandidates(lines, oldEvents, newEvents)).toEqual({ missing: [3], splits: [{ old: ev(1200, 4000), parts: [1, 2] }] });
  });
});

describe('merging them into the transcript', () => {
  // Tây Du Ký 29:27: one line made of one subtitle, which held two.
  const before = line('seg_0001', 0, 900, '你可愿西行', { speakerId: 'SPEAKER_106' });
  const split = line('seg_0002', 1000, 4000, '老僧多谢', { speakerId: 'SPEAKER_116', voiceId: 'vi-thu', speakerLowConfidence: undefined });
  const after = line('seg_0003', 4200, 5000, '去吧', { speakerId: 'SPEAKER_100' });
  const oldEvents = [ev(0, 900), ev(1000, 4000), ev(4200, 5000)];
  const newEvents = [ev(0, 900), ev(1000, 2400), ev(2600, 4000), ev(4200, 5000)];

  it('keeps the line on the part it was read from, and makes the other part a line with its speaker, unsure', () => {
    const plan = planSubtitleMerge({
      lines: [before, split, after],
      oldEvents,
      newEvents,
      reads: reads([
        [1, read('老僧多谢')],
        [2, read('圣僧点化')],
      ]),
      sourceLanguage: 'zh',
      parts: [{ index: 3, startMs: 0, endMs: 10_000 }],
    });
    expect(plan.lines.map((l) => [l.id, l.startMs, l.endMs, l.sourceText, l.speakerId])).toEqual([
      ['seg_0001', 0, 900, '你可愿西行', 'SPEAKER_106'],
      ['seg_0002', 1000, 2400, '老僧多谢', 'SPEAKER_116'],
      ['seg_0003', 2600, 4000, '圣僧点化', 'SPEAKER_116'],
      ['seg_0004', 4200, 5000, '去吧', 'SPEAKER_100'],
    ]);
    // The kept line keeps every field; only the new one is marked unsure.
    expect(plan.lines[1]).toMatchObject({ voiceId: 'vi-thu' });
    expect(plan.lines[1]!.speakerLowConfidence).toBeUndefined();
    expect(plan.lines[2]).toMatchObject({ speakerLowConfidence: true });
    expect(plan.changes).toEqual([
      {
        kind: 'split',
        id: 'seg_0003',
        startMs: 2600,
        endMs: 4000,
        text: '圣僧点化',
        speakerId: 'SPEAKER_116',
        speakerFrom: 'split-line',
        splitFrom: { id: 'seg_0002', newId: 'seg_0002', startMs: 1000, endMs: 2400, text: '老僧多谢' },
        before: { id: 'seg_0002', startMs: 1000, endMs: 2400, text: '老僧多谢', speakerId: 'SPEAKER_116' },
        after: { id: 'seg_0004', startMs: 4200, endMs: 5000, text: '去吧', speakerId: 'SPEAKER_100' },
        part: 3,
      },
    ]);
    expect(plan.range).toEqual({ fromMs: 1000, toMs: 4000 });
  });

  it('moves the start of a line whose text is the second part, and makes the first part a line', () => {
    const plan = planSubtitleMerge({
      lines: [before, line('seg_0002', 1000, 4000, '后来我想起来', { speakerId: 'SPEAKER_101' }), after],
      oldEvents,
      newEvents,
      reads: reads([
        [1, read('我为何留下呢')],
        [2, read('后来我想起来')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(plan.lines.slice(1, 3).map((l) => [l.startMs, l.endMs, l.sourceText])).toEqual([
      [1000, 2400, '我为何留下呢'],
      [2600, 4000, '后来我想起来'],
    ]);
    expect(plan.changes.map((c) => [c.kind, c.text, c.speakerId])).toEqual([['split', '我为何留下呢', 'SPEAKER_101']]);
  });

  it('adds a subtitle no line holds, with the nearest line\'s speaker, unsure', () => {
    const plan = planSubtitleMerge({
      lines: [before, after],
      oldEvents: [ev(0, 900), ev(2000, 3000), ev(4200, 5000)],
      newEvents: [ev(0, 900), ev(2000, 3000), ev(4200, 5000)],
      reads: reads([[1, read('好人难做')]]),
      sourceLanguage: 'zh',
    });
    expect(plan.changes).toMatchObject([{ kind: 'added', id: 'seg_0002', startMs: 2000, endMs: 3000, text: '好人难做', speakerFrom: 'nearest-line' }]);
    // Nearer to the line after it (1,200 ms) than to the one before (1,100 ms)? No: before.
    expect(plan.changes[0]!.speakerId).toBe('SPEAKER_106');
    expect(plan.lines[1]).toMatchObject({ speakerLowConfidence: true });
  });

  it('never touches a locked line or a song, and reports them', () => {
    for (const fixed of [{ locked: true }, { song: true }]) {
      const plan = planSubtitleMerge({
        lines: [before, { ...split, ...fixed }, after],
        oldEvents,
        newEvents,
        reads: reads([
          [1, read('老僧多谢')],
          [2, read('圣僧点化')],
        ]),
        sourceLanguage: 'zh',
      });
      expect(plan.changes).toEqual([]);
      expect(plan.lines.map((l) => [l.startMs, l.endMs])).toEqual([
        [0, 900],
        [1000, 4000],
        [4200, 5000],
      ]);
      expect(plan.skipped).toMatchObject([{ reason: 'locked' in fixed ? 'locked' : 'song', lineId: 'seg_0002' }]);
    }
  });

  it('makes a subtitle between two sung lines a song too', () => {
    const plan = planSubtitleMerge({
      lines: [{ ...before, song: true }, { ...after, song: true }],
      oldEvents: [ev(0, 900), ev(4200, 5000)],
      newEvents: [ev(0, 900), ev(2000, 3000), ev(4200, 5000)],
      reads: reads([[1, read('月亮代表我的心')]]),
      sourceLanguage: 'zh',
    });
    expect(plan.changes).toMatchObject([{ kind: 'added', song: true }]);
    expect(plan.lines[1]).toMatchObject({ song: true });
  });

  it('leaves alone the same subtitle read twice, a line it cannot place, and reads it cannot use', () => {
    // A cut of the picture behind one subtitle split it: both parts read the same.
    const same = planSubtitleMerge({
      lines: [before, split, after],
      oldEvents,
      newEvents,
      reads: reads([
        [1, read('老僧多谢')],
        [2, read('老僧多谢!')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(same.changes).toEqual([]);
    expect(same.skipped).toMatchObject([{ reason: 'repeat' }]);
    // The line's text is neither read: someone rewrote it.
    const rewritten = planSubtitleMerge({
      lines: [before, { ...split, sourceText: '多谢圣僧' }, after],
      oldEvents,
      newEvents,
      reads: reads([
        [1, read('一切有为法')],
        [2, read('如梦幻泡影')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(rewritten.changes).toEqual([]);
    expect(rewritten.skipped).toMatchObject([{ reason: 'unsure', lineId: 'seg_0002' }]);
    // Unsure, Latin letters only, nothing left once cleaned.
    const unusable = planSubtitleMerge({
      lines: [before, after],
      oldEvents: [ev(0, 900), ev(4200, 5000)],
      newEvents: [ev(0, 900), ev(1000, 1800), ev(2000, 2800), ev(3000, 3800), ev(4200, 5000)],
      reads: reads([
        [1, read('好人难做', 0.4)],
        [2, read('ABC')],
        [3, read('关注持续更新 #')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(unusable.changes).toEqual([]);
    expect(unusable.skipped.map((s) => s.reason)).toEqual(['unreadable', 'not-source-script', 'unreadable']);
  });

  it("adds nothing a neighbour already says, as a fade or a line folded in by hand", () => {
    const plan = planSubtitleMerge({
      lines: [before, line('seg_0002', 3000, 5000, '好人难做我就说吧', { speakerId: 'SPEAKER_100' })],
      oldEvents: [ev(0, 900), ev(3000, 5000)],
      newEvents: [ev(0, 900), ev(1500, 2500), ev(3000, 5000)],
      reads: reads([[1, read('好人难做')]]),
      sourceLanguage: 'zh',
    });
    expect(plan.changes).toEqual([]);
    expect(plan.skipped).toMatchObject([{ reason: 'repeat', text: '好人难做' }]);
  });
});

/** No two lines of a plan overlap, and none ends before it starts: the write refuses the whole merge on one. */
function expectNoOverlaps(lines: readonly TranscriptSegment[]): void {
  for (const [i, l] of lines.entries()) {
    expect(l.endMs, l.id).toBeGreaterThan(l.startMs);
    if (i > 0) expect(l.startMs, l.id).toBeGreaterThanOrEqual(lines[i - 1]!.endMs);
  }
}

describe('a merge never overlaps its neighbours (Tây Du Ký dry run, 0.28.0: 26 of 1,788)', () => {
  it('drops a part a neighbour already says: the new scan cut where the old one did not', () => {
    // 0:23.8: the old scan had the two subtitles apart already, cut at 25.8 s;
    // the new one cuts at 25.0/25.2, so its second part reaches into the line
    // that already says it.
    const lines = [
      line('seg_0010', 21400, 23800, '非要凡人历经千难万险', { speakerId: 'SPEAKER_100' }),
      line('seg_0011', 23800, 25800, '去求取真经', { speakerId: 'SPEAKER_100' }),
      line('seg_0012', 25800, 26400, '是渡人还是戏人', { speakerId: 'SPEAKER_100' }),
    ];
    const plan = planSubtitleMerge({
      lines,
      oldEvents: [ev(21400, 23800), ev(23800, 25800), ev(25800, 26400)],
      newEvents: [ev(21400, 23800), ev(23800, 25000), ev(25200, 26400)],
      reads: reads([
        [1, read('去求取真经')],
        [2, read('是渡人还是戏人')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(plan.changes).toEqual([]);
    // Nothing came in: the line keeps its own time.
    expect(plan.lines.map((l) => [l.startMs, l.endMs])).toEqual([
      [21400, 23800],
      [23800, 25800],
      [25800, 26400],
    ]);
    expect(plan.skipped).toMatchObject([{ reason: 'repeat', text: '是渡人还是戏人' }]);
  });

  it('trims a missing subtitle that reaches into the next line', () => {
    // 21:29: 受了因果 was hidden between 收他为徒 and 若他不离, and its frames run 200 ms into the next line.
    const lines = [
      line('seg_0648', 1288800, 1289400, '贫僧心中已', { speakerId: 'SPEAKER_100' }),
      line('seg_0649', 1289400, 1290600, '收他为徒', { speakerId: 'SPEAKER_100' }),
      line('seg_0650', 1290600, 1291800, '若他不离', { speakerId: 'SPEAKER_100' }),
    ];
    const plan = planSubtitleMerge({
      lines,
      oldEvents: [ev(1288800, 1289400), ev(1289400, 1290600), ev(1290600, 1291800)],
      newEvents: [ev(1288800, 1289400), ev(1289400, 1290000), ev(1290200, 1290800), ev(1291000, 1291800)],
      reads: reads([
        [1, read('收他为徒')],
        [2, read('受了因果')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(plan.lines.map((l) => [l.startMs, l.endMs, l.sourceText])).toEqual([
      [1288800, 1289400, '贫僧心中已'],
      [1289400, 1290000, '收他为徒'],
      [1290200, 1290600, '受了因果'],
      [1290600, 1291800, '若他不离'],
    ]);
    expectNoOverlaps(plan.lines);
  });

  it('leaves alone a line whose time does not fit its own subtitle, and says so', () => {
    // 4:22:52: 猴哥师弟's time was moved onto the speech, after its subtitle ended.
    const lines = [
      line('seg_7790', 15773900, 15774800, '猴哥师弟', { speakerId: 'SPEAKER_102' }),
      line('seg_7791', 15774800, 15776000, '先救师傅走', { speakerId: 'SPEAKER_102' }),
    ];
    const plan = planSubtitleMerge({
      lines,
      oldEvents: [ev(15772600, 15774800), ev(15774800, 15776000)],
      newEvents: [ev(15772600, 15773800), ev(15773800, 15774800), ev(15774800, 15776000)],
      reads: reads([
        [0, read('猴哥师弟')],
        [1, read('莫要恋战')],
      ]),
      sourceLanguage: 'zh',
    });
    expect(plan.changes).toEqual([]);
    expect(plan.lines.map((l) => [l.startMs, l.endMs])).toEqual([
      [15773900, 15774800],
      [15774800, 15776000],
    ]);
    expect(plan.skipped).toMatchObject([{ reason: 'unsure', lineId: 'seg_7790' }]);
  });
});

describe('a read as a line keeps it', () => {
  it('without the channel badge (and its misreads), # and 丨, or a bracket without its pair', () => {
    expect(cleanSubtitleText('你可愿西行#')).toBe('你可愿西行');
    expect(cleanSubtitleText('关注持续更新 老僧多谢')).toBe('老僧多谢');
    expect(cleanSubtitleText('关汪持续更新丨圣僧点化')).toBe('圣僧点化');
    expect(cleanSubtitleText('【好人难做')).toBe('好人难做');
    expect(cleanSubtitleText('（笑）好人难做')).toBe('（笑）好人难做');
    // Ordinary words that share two of its characters stay.
    expect(cleanSubtitleText('我们会持续努力')).toBe('我们会持续努力');
  });

  it('without the marks at its edges, which are the frames around it (0.28.1 rescans, claude-dubber)', () => {
    expect(cleanSubtitleText('、念卷经文')).toBe('念卷经文');
    expect(cleanSubtitleText('·．师不下手')).toBe('师不下手');
    expect(cleanSubtitleText('”怎么个可惜法')).toBe('怎么个可惜法');
    expect(cleanSubtitleText('叫我老陈头就行，')).toBe('叫我老陈头就行');
    expect(cleanSubtitleText('！马蜂跟着我')).toBe('马蜂跟着我');
    expect(cleanSubtitleText('，，那些尖牙利爪都伤不了咱们')).toBe('那些尖牙利爪都伤不了咱们');
    expect(cleanSubtitleText('根本撑不了多久，，，')).toBe('根本撑不了多久');
    expect(cleanSubtitleText('你看·．．．.')).toBe('你看');
    // A question or an exclamation still ends a line, once; a pair of brackets or quotes stays.
    expect(cleanSubtitleText('谁？')).toBe('谁？');
    expect(cleanSubtitleText('什么？！')).toBe('什么？！');
    expect(cleanSubtitleText('啊！！')).toBe('啊！');
    expect(cleanSubtitleText('“你是谁？”')).toBe('“你是谁？”');
    expect(cleanSubtitleText('《心经》')).toBe('《心经》');
    // Letters and digits are words: a game's system lines say them.
    expect(cleanSubtitleText('获得进化点1')).toBe('获得进化点1');
    expect(cleanSubtitleText('鳄金龟x5')).toBe('鳄金龟x5');
    expect(cleanSubtitleText('？！')).toBe('');
  });
});

describe('a merge the size of a long series', () => {
  it("plans 48,000 lines with 12,000 split subtitles in well under the backend's stall", () => {
    // Xuyên Không Về Đại Tống: 48,229 lines and 1,893 changes held the whole
    // backend 1.0 and 1.5 s, the dry run's plan and the apply's (2026-12-01):
    // each change looked its lines up by walking all of them. That way this
    // merge took 5.6-6.7 s on the user's PC, against 0.4 s now.
    const cjk = (i: number, salt: number): string =>
      String.fromCodePoint(...[7, 13, 31, 57].map((m, j) => 0x4e00 + ((i * m + salt * 101 + j * 977) % 20_000)));
    const lines: TranscriptSegment[] = [];
    const oldEvents: { startMs: number; endMs: number }[] = [];
    const newEvents: { startMs: number; endMs: number }[] = [];
    const heard = new Map<number, MergeRead>();
    for (let i = 0; i < 48_000; i++) {
      const startMs = i * 2000;
      lines.push(line(`seg_${String(i + 1).padStart(4, '0')}`, startMs, startMs + 1600, cjk(i, 1), { speakerId: 'SPEAKER_00' }));
      oldEvents.push(ev(startMs, startMs + 1600));
      if (i % 4 === 0) {
        newEvents.push(ev(startMs, startMs + 700));
        heard.set(newEvents.length - 1, read(cjk(i, 1)));
        newEvents.push(ev(startMs + 900, startMs + 1600));
        heard.set(newEvents.length - 1, read(cjk(i, 2)));
      } else newEvents.push(ev(startMs, startMs + 1600));
    }
    const started = performance.now();
    const plan = planSubtitleMerge({ lines, oldEvents, newEvents, reads: heard, sourceLanguage: 'zh' });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(plan.changes).toHaveLength(12_000);
    expect(plan.lines).toHaveLength(60_000);
    expect(plan.changes[0]).toMatchObject({ kind: 'split', splitFrom: { id: 'seg_0001', newId: 'seg_0001' } });
  });
});
