import { describe, expect, it } from 'vitest';
import type { TranscriptSegment } from '@videodubber/shared';
import {
  applyReviewOutcome,
  checkAndRepairLines,
  linesFailingChecks,
  planUnitShortening,
  retryFailingLines,
  sheetNamesIn,
  shortenOverflowingLines,
  tightenOneLine,
  type PassChat,
} from './dubPasses.js';
import { MAX_CUT_SHARE } from './contextEngine.js';

const zhVi = { sourceLanguage: 'zh', targetLanguage: 'vi-VN' };

function line(id: string, sourceText: string, translatedText: string, startMs = 0, endMs = 2000): TranscriptSegment {
  return { id, index: Number(id.replace(/\D/g, '')), startMs, endMs, sourceText, translatedText };
}

/** A chat answering each request with `reply(id, prompt)` for the ids in it. */
function chat(reply: (id: string, prompt: string) => string): PassChat & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async chatComplete(_system, user) {
      prompts.push(user);
      const ids = [...user.matchAll(/^(seg_\d{4})/gm)].map((m) => m[1]!);
      return JSON.stringify({ segments: ids.map((id) => ({ id, text: reply(id, user) })) });
    },
  };
}

describe('checkAndRepairLines (translation step)', () => {
  const segments = [
    line('seg_0001', '昆仑旭每天都有快死', 'Kunlun Xu ngày nào cũng suýt chết.', 0, 2500),
    line('seg_0002', '你干什么', 'Ngươi làm gì vậy?', 2500, 3500),
    line('seg_0003', '谢谢师尊', 'Cảm ơn thầy/cô', 3500, 5000),
    line('seg_0004', '鸿蒙', '', 5000, 6000),
  ];

  it('repairs failing lines with their neighbours and flags what is still bad', async () => {
    const engine = chat((id) =>
      id === 'seg_0001' ? 'Côn Lôn Khư ngày nào cũng suýt chết.' : id === 'seg_0003' ? 'Cảm ơn thầy/cô ạ' : '',
    );
    const out = await checkAndRepairLines({ ...zhVi, segments }, engine);
    // Only the failing lines went to the model — one request per line (a 4B
    // model mixed lines up in batches) — each with its problem.
    // (seg_0004's empty answer is asked again once.)
    expect(engine.prompts.map((p) => p.match(/^seg_\d{4}/m)?.[0])).toEqual(['seg_0001', 'seg_0003', 'seg_0004', 'seg_0004']);
    expect(engine.prompts[0]).toContain('problem: it contains a romanized name (pinyin');

    const text = out.segments.map((s) => s.translatedText);
    expect(text[0]).toBe('Côn Lôn Khư ngày nào cũng suýt chết.');
    expect(out.segments[0]!.qualityFlags).toBeUndefined();
    // Not better → kept, flagged.
    expect(text[2]).toBe('Cảm ơn thầy/cô');
    expect(out.segments[2]!.qualityFlags).toEqual(['alternatives']);
    // Empty and unrepaired → the source, FLAGGED (never silently).
    expect(text[3]).toBe('鸿蒙');
    expect(out.segments[3]!.qualityFlags).toEqual(['untranslated']);
    expect(out.repaired).toEqual([
      { id: 'seg_0001', before: 'Kunlun Xu ngày nào cũng suýt chết.', after: 'Côn Lôn Khư ngày nào cũng suýt chết.' },
    ]);
    expect(out.flagged.map((f) => f.id)).toEqual(['seg_0003', 'seg_0004']);
  });

  it('without an engine flags failures and clears stale flags on clean lines', async () => {
    const stale = [{ ...segments[1]!, qualityFlags: ['pinyin' as const] }, segments[2]!];
    const out = await checkAndRepairLines({ ...zhVi, segments: stale }, undefined);
    expect(out.segments[0]!.qualityFlags).toBeUndefined();
    expect(out.segments[1]!.qualityFlags).toEqual(['alternatives']);
  });
});

describe('a word the character sheet bans (finding #14)', () => {
  const sheet = { bannedWords: ['tôi', 'bạn'], allowedPhrases: ['bạn bè'] };

  it('repairs a line that says one, telling the model which; a repair that keeps it is refused', async () => {
    const segments = [
      line('seg_0001', '贫僧观道长', 'Tôi đây, đạo trưởng.', 0, 2000),
      line('seg_0002', '你所谓的真经', 'Ý bạn là gì?', 2000, 3500),
      line('seg_0003', '我的朋友', 'Bạn bè của ta.', 3500, 5000),
    ];
    const engine = chat((id) => (id === 'seg_0001' ? 'Bần tăng đây, đạo trưởng.' : 'Ý bạn là sao?'));
    const out = await checkAndRepairLines({ ...zhVi, segments, documentContext: sheet }, engine);
    // Only the two lines that use a banned word went to the model.
    expect(engine.prompts.map((p) => p.match(/^seg_\d{4}/m)?.[0])).toEqual(['seg_0001', 'seg_0002']);
    // The line's own word, with its period forms and the source's 贫僧 (B3).
    expect(engine.prompts[0]).toContain('it uses "tôi", which the character sheet rules out for this story');
    expect(engine.prompts[0]).toContain('贫僧 → "bần tăng"');
    expect(out.segments.map((s) => s.translatedText)).toEqual(['Bần tăng đây, đạo trưởng.', 'Ý bạn là gì?', 'Bạn bè của ta.']);
    expect(out.segments[0]!.qualityFlags).toBeUndefined();
    expect(out.segments[1]!.qualityFlags).toEqual(['register']);
    expect(out.segments[2]!.qualityFlags).toBeUndefined();
  });

  it('counts it before voicing, and the second try names the words at fault', async () => {
    const lines = [line('seg_0001', '俺老猪往后', 'Tôi đi sau.')];
    expect(linesFailingChecks(lines, zhVi)).toEqual([]);
    const engine = chat(() => 'Lão Trư đi sau.');
    const out = await retryFailingLines({ ...zhVi, segments: lines, documentContext: sheet }, engine);
    expect(out.checked).toBe(1);
    expect(engine.prompts[0]).toMatch(/words at fault: .*"tôi"/);
    expect(out.repaired).toEqual([{ id: 'seg_0001', before: 'Tôi đi sau.', after: 'Lão Trư đi sau.' }]);
  });

  it('tells the repair who speaks and what the pronoun guide says of them (Tây Du Ký part 4, seg_0727)', async () => {
    // The whole guide was in the header, and the second try still kept "tôi"
    // twice in Đường Tăng's line to a ghost: the line said only its speaker id.
    const tdk = {
      ...sheet,
      cast: [
        { name: 'Đường Tăng / Huyền Trang (唐僧 / 玄奘 / 三藏)', role: 'thánh tăng thỉnh kinh', speakerId: 'SPEAKER_100' },
        { name: 'Oan hồn (男鬼)', speakerId: 'SPEAKER_138' },
      ],
      pronounGuide:
        "BỐI CẢNH CỔ TRANG: tuyệt đối không dùng 'tôi', 'bạn'. Quan Âm với Đường Tăng: xưng 'ta', gọi 'ngươi'. " +
        "Đường Tăng: với yêu quái và người lạ xưng 'bần tăng', gọi đối phương theo thân phận (thí chủ, đại vương). " +
        "Ngộ Không gọi Bát Giới 'Ngốc Tử'. Các đồ đệ gọi Huyền Trang 'sư phụ', xưng 'con'.",
    };
    const lines = [{ ...line('seg_0727', '你谢贫僧度了冤魂那你呢', 'Ông cảm ơn tôi đã giúp linh hồn, còn ông thì sao?'), speakerId: 'SPEAKER_100' }];
    const engine = chat(() => 'Thí chủ tạ ơn bần tăng độ oan hồn, còn thí chủ thì sao?');
    const out = await retryFailingLines({ ...zhVi, segments: lines, documentContext: tdk }, engine);
    const prompt = engine.prompts[0]!;
    expect(prompt).toContain('seg_0727 (SPEAKER_100 = Đường Tăng / Huyền Trang)');
    const notes = prompt.split('\n').find((l) => l.includes('how Đường Tăng / Huyền Trang speaks'))!;
    // The guide's sentences that name him, and none of the others.
    expect(notes).toContain("xưng 'bần tăng', gọi đối phương theo thân phận (thí chủ, đại vương).");
    expect(notes).toContain("Các đồ đệ gọi Huyền Trang 'sư phụ', xưng 'con'.");
    expect(notes).not.toContain('Ngốc Tử');
    expect(notes).not.toContain('BỐI CẢNH');
    expect(out.repaired.map((r) => r.after)).toEqual(['Thí chủ tạ ơn bần tăng độ oan hồn, còn thí chủ thì sao?']);
  });

  it('gives no speaker notes to a line whose fault is not a banned word, or whose speaker the sheet does not name', async () => {
    const tdk = { ...sheet, cast: [{ name: 'Đường Tăng', speakerId: 'SPEAKER_100' }], pronounGuide: "Đường Tăng xưng 'bần tăng'." };
    const lines = [
      { ...line('seg_0001', '孙悟空', 'Sun Wukong đây.'), speakerId: 'SPEAKER_100' },
      { ...line('seg_0002', '我来了', 'Tôi đến rồi.', 2000, 4000), speakerId: 'SPEAKER_007' },
    ];
    const engine = chat(() => '');
    await retryFailingLines({ ...zhVi, segments: lines, documentContext: tdk }, engine);
    expect(engine.prompts.length).toBeGreaterThan(0);
    for (const p of engine.prompts) expect(p).not.toMatch(/speaks and addresses others/);
    expect(engine.prompts.some((p) => p.includes('seg_0002 (SPEAKER_007)'))).toBe(true);
  });

  it('the review outcome flags a line that brings one back', () => {
    const out = applyReviewOutcome(
      [line('seg_0001', '你好', 'Chào ngươi.')],
      { segments: [{ id: 'seg_0001', translatedText: 'Chào bạn.' }], changes: [] },
      { ...zhVi, register: { banned: ['bạn'], allowed: [] } },
    );
    expect(out.segments[0]!.qualityFlags).toEqual(['register']);
  });

  it('never flags nor repairs the lines of a character marked modern (Xuyên Không Về Đại Tống, B9)', async () => {
    const xk = {
      ...sheet,
      cast: [
        { name: 'Lâm Chiêu', speakerId: 'SPEAKER_01', register: 'modern' as const },
        { name: 'Chu Hậu Đức', speakerId: 'SPEAKER_02' },
      ],
    };
    const segments = [
      { ...line('seg_0001', '我先走了', 'Tôi đi trước đây.', 0, 2000), speakerId: 'SPEAKER_01' },
      { ...line('seg_0002', '俺想着便先把那处拨给你们', 'Tôi định giao chỗ đó cho các ngươi.', 2000, 4000), speakerId: 'SPEAKER_02' },
    ];
    expect(linesFailingChecks(segments, { ...zhVi, register: { banned: ['tôi'], allowed: [], exempt: ['SPEAKER_01'] } }).map((s) => s.id)).toEqual([
      'seg_0002',
    ]);
    const engine = chat(() => 'Ta định giao chỗ đó cho các ngươi.');
    const out = await checkAndRepairLines({ ...zhVi, segments, documentContext: xk }, engine);
    expect(engine.prompts.map((p) => p.match(/^seg_\d{4}/m)?.[0])).toEqual(['seg_0002']);
    expect(engine.prompts[0]).toContain('俺 → "ta"');
    expect(out.segments.map((s) => s.translatedText)).toEqual(['Tôi đi trước đây.', 'Ta định giao chỗ đó cho các ngươi.']);
    expect(out.segments.map((s) => s.qualityFlags)).toEqual([undefined, undefined]);
  });

  it('a last try before voicing changes only the banned words, told their period forms (Tây Du Ký, B3/B5/B7)', async () => {
    const lines = [line('seg_0001', '那就休怪我了', 'Vậy thì đừng trách tôi nhé.')];
    // Both free rewrites keep "tôi", as the model did; told to change only that word, it does.
    const engine = chat((_id, prompt) => (prompt.includes('change ONLY those words') ? 'Vậy thì đừng trách ta nhé.' : 'Thế thì đừng trách tôi nhé.'));
    const out = await retryFailingLines({ ...zhVi, segments: lines, documentContext: sheet }, engine);
    expect(engine.prompts).toHaveLength(3);
    expect(engine.prompts[2]).toContain('"tôi" → ta');
    expect(out.repaired).toEqual([{ id: 'seg_0001', before: 'Vậy thì đừng trách tôi nhé.', after: 'Vậy thì đừng trách ta nhé.' }]);
    expect(out.flagged).toEqual([]);
  });
});

describe('applyReviewOutcome (refine step)', () => {
  it('keeps locked lines verbatim and refreshes every line’s flags', () => {
    const segments = [
      { ...line('seg_0001', '你好', 'Câu do tôi viết'), locked: true },
      { ...line('seg_0002', '谢谢', 'Cảm ơn thầy/cô'), qualityFlags: ['alternatives' as const] },
    ];
    const out = applyReviewOutcome(
      segments,
      {
        segments: [
          { id: 'seg_0001', translatedText: 'máy sửa 1' },
          { id: 'seg_0002', translatedText: 'Cảm ơn sư phụ' },
        ],
        changes: [
          { id: 'seg_0001', source: '你好', before: 'Câu do tôi viết', after: 'máy sửa 1' },
          { id: 'seg_0002', source: '谢谢', before: 'Cảm ơn thầy/cô', after: 'Cảm ơn sư phụ' },
        ],
      },
      zhVi,
    );
    expect(out.segments.map((s) => s.translatedText)).toEqual(['Câu do tôi viết', 'Cảm ơn sư phụ']);
    expect(out.segments[1]!.qualityFlags).toBeUndefined();
    expect(out.applied.map((c) => c.id)).toEqual(['seg_0002']);
    expect(out.lockedSkipped).toEqual(['seg_0001']);
  });

  it('leaves a locked line exactly as the user left it, flags included', () => {
    // The editor clears a line's flags when the user rewrites it; the review
    // re-checking it put "alternatives" back on the user's own wording.
    const mine = { ...line('seg_0001', '谢谢', 'Cảm ơn thầy/cô'), locked: true };
    const out = applyReviewOutcome([mine], { segments: [], changes: [] }, zhVi);
    expect(out.segments[0]).toEqual(mine);
  });
});

describe('planUnitShortening', () => {
  const nine = 'một hai ba bốn năm sáu bảy tám chín';

  it('assumes the target language pace, not Vietnamese, when no rate is known', () => {
    // 12 English words in 6 s (2 words/s) and a 4 s slot. At the Vietnamese
    // 4.6/s this ordinary clip looked like an engine failure: no cut planned.
    const plan = planUnitShortening(
      { generatedMs: 6000, availableMs: 4000 },
      [{ id: 'a', text: 'I told you we would never make it back before the storm' }],
      'en',
      undefined,
    );
    expect(plan).toEqual([{ id: 'a', units: 12, target: 8, max: 9 }]);
  });

  it('sizes each member from the clip itself so the unit fits at the comfortable speed-up', () => {
    // 18 syllables read in 5400 ms = 300 ms each; 2900 ms × 1.15 fits 11.
    const plan = planUnitShortening(
      { generatedMs: 5400, availableMs: 2900 },
      [
        { id: 'a', text: nine },
        { id: 'b', text: nine },
      ],
      'vi',
      3.5,
    );
    expect(plan).toEqual([
      { id: 'a', units: 9, target: 5, max: 5 },
      { id: 'b', units: 9, target: 5, max: 5 },
    ]);
  });

  it('leaves locked and very short members alone and never asks for more than the cut cap', () => {
    const plan = planUnitShortening(
      { generatedMs: 9000, availableMs: 1000 },
      [
        { id: 'locked', text: nine, locked: true },
        { id: 'short', text: 'Có mặt!' },
        { id: 'long', text: nine },
      ],
      'vi',
      3.5,
    );
    expect(plan.map((p) => p.id)).toEqual(['long']);
    expect(plan[0]!.max).toBe(Math.ceil(9 * (1 - MAX_CUT_SHARE)));
  });

  it('treats an absurdly slow clip as an engine failure and plans from the voice rate', () => {
    // VieNeu once read a 6-syllable line for 24 s: 4 s per syllable is not pace.
    const plan = planUnitShortening({ generatedMs: 24_000, availableMs: 1500 }, [{ id: 'a', text: 'Sức mạnh gần như vô hạn' }], 'vi', 3.5);
    expect(plan).toEqual([]); // at 3.5/s the six syllables fit 1.5 s × 1.15 — nothing to cut
  });

  it('does nothing when the unit already fits', () => {
    expect(planUnitShortening({ generatedMs: 2000, availableMs: 2000 }, [{ id: 'a', text: nine }], 'vi', 3.5)).toEqual([]);
  });
});

describe('shortenOverflowingLines (auto-fit)', () => {
  const nine = 'một hai ba bốn năm sáu bảy tám chín';
  const segments = [
    line('seg_0001', '我只要掉一根毫毛', nine, 0, 1000),
    line('seg_0002', '你们都得死', nine, 1000, 2000),
    line('seg_0003', '在', 'Có mặt!', 2900, 3500),
  ];
  const units = [{ id: 'seg_0001', memberIds: ['seg_0001', 'seg_0002'], generatedMs: 5400, availableMs: 2900 }];

  it('runs a strict second pass only for units still estimated too long — all before any synthesis', async () => {
    let pass = 0;
    const engine = chat((id, prompt) => {
      if (prompt.includes('HARD limit')) return 'một hai ba bốn năm';
      pass = 1;
      return id === 'seg_0001' ? 'một hai ba bốn năm sáu bảy' : 'một hai ba bốn năm sáu bảy tám';
    });
    const out = await shortenOverflowingLines({ ...zhVi, units, segments, perSecond: 3.5 }, engine);
    expect(pass).toBe(1);
    expect(engine.prompts).toHaveLength(4); // 2 lines × 2 passes, one line per request
    expect(engine.prompts.filter((p) => p.includes('HARD limit'))).toHaveLength(2);
    expect(out.accepted.get('seg_0001')).toBe('một hai ba bốn năm');
    expect(out.accepted.get('seg_0002')).toBe('một hai ba bốn năm');
    expect(out.changes.map((c) => [c.id, c.unitsBefore, c.unitsAfter])).toEqual([
      ['seg_0001', 9, 5],
      ['seg_0002', 9, 5],
    ]);
    expect(out.stillLong).toEqual([]);
  });

  it('never lets two passes compound past the cut cap of the ORIGINAL line', async () => {
    // Pass 1 accepts 9 → 5; pass 2 offers 2 syllables: 5 → 2 would be a 78% cut of the original 9.
    const engine = chat((_id, prompt) => (prompt.includes('HARD limit') ? 'một hai' : 'một hai ba bốn năm'));
    const tight = [{ id: 'seg_0001', memberIds: ['seg_0001', 'seg_0002'], generatedMs: 5400, availableMs: 1200 }];
    const out = await shortenOverflowingLines({ ...zhVi, units: tight, segments, perSecond: 3.5 }, engine);
    expect(out.accepted.get('seg_0001')).toBe('một hai ba bốn năm');
    expect(out.rejected.some((r) => r.reason.includes('cut too far'))).toBe(true);
  });

  it('refuses re-translations that are not shorter or not clean, and records why', async () => {
    const engine = chat((id) => (id === 'seg_0001' ? 'Tôi chỉ cần một sợi lông 毫毛' : `${nine} mười`));
    const out = await shortenOverflowingLines({ ...zhVi, units, segments, perSecond: 3.5 }, engine);
    expect(out.accepted.size).toBe(0);
    expect(out.rejected.map((r) => r.reason)).toEqual(
      expect.arrayContaining([expect.stringContaining('fails line checks'), expect.stringContaining('not shorter')]),
    );
    expect(out.stillLong).toEqual(['seg_0001']);
  });
});

describe('tightenOneLine (editor)', () => {
  const segments = [
    line('seg_0001', '你们敢动我', 'Các ngươi dám động vào ta?', 0, 1500),
    line('seg_0002', '此乃上古至高道术', 'Đây chính là đạo thuật tối cao từ thời thượng cổ đấy', 1500, 3500),
    line('seg_0003', '师父会来', 'Sư phụ sẽ đến.', 3600, 5000),
  ];

  it('shortens the current line within its window and neighbours', async () => {
    const engine = chat(() => 'Đây là đạo thuật tối cao thượng cổ');
    const out = await tightenOneLine({ ...zhVi, segments, segmentId: 'seg_0002', windowMs: 2000, perSecond: 3.5 }, engine);
    expect(out).toEqual({ text: 'Đây là đạo thuật tối cao thượng cổ', shortened: true });
    expect(engine.prompts[0]).toContain('context before (do not copy): 你们敢动我 => Các ngươi dám động vào ta?');
    expect(engine.prompts[0]).toContain('context after (do not copy): 师父会来 => Sư phụ sẽ đến.');
  });

  it('keeps the line and says why when the proposal is refused', async () => {
    const out = await tightenOneLine(
      { ...zhVi, segments, segmentId: 'seg_0002', windowMs: 2000, perSecond: 3.5 },
      chat(() => 'Tránh làm vỡ.'),
    );
    expect(out.shortened).toBe(false);
    expect(out.text).toBe('Đây chính là đạo thuật tối cao từ thời thượng cổ đấy');
    expect(out.reason).toContain('cut too far');
  });
});

describe('before voicing: the second try (claude-dubber H7)', () => {
  const sheet = {
    corrections: [{ heard: '潘伯牙', is: '潘博雅' }],
    glossary: [{ source: '反相之地', target: 'Vùng Đất Đảo Ngược' }],
    cast: [{ name: 'Phan Bác Nhã (潘博雅)', speakerId: 'SPEAKER_02' }, { name: 'A Cẩu' }],
  };
  it("gives each line the sheet's names its source holds, after the corrections", () => {
    expect(sheetNamesIn('潘伯牙来到了反相之地', sheet)).toEqual([
      { source: '反相之地', target: 'Vùng Đất Đảo Ngược' },
      { source: '潘博雅', target: 'Phan Bác Nhã' },
    ]);
    expect(sheetNamesIn('你好', sheet)).toEqual([]);
    expect(sheetNamesIn('潘博雅', undefined)).toEqual([]);
  });

  it('without a model only checks: locked lines and songs are neither touched nor counted', async () => {
    const lines = [
      line('seg_0001', '昆仑墟', 'Kunlun Xu đến rồi'),
      { ...line('seg_0002', '谢谢', 'Cảm ơn thầy/cô'), locked: true },
      { ...line('seg_0003', '啦啦啦', 'La la la/la'), song: true },
      line('seg_0004', '好', 'Được'),
    ];
    expect(linesFailingChecks(lines, zhVi).map((s) => s.id)).toEqual(['seg_0001']);
    const out = await retryFailingLines({ ...zhVi, segments: lines }, undefined);
    expect(out.checked).toBe(1);
    expect(out.flagged).toEqual([{ id: 'seg_0001', flags: ['pinyin'], text: 'Kunlun Xu đến rồi' }]);
    expect(out.segments[0]!.qualityFlags).toEqual(['pinyin']);
    expect(out.segments[1]).toBe(lines[1]);
    expect(out.segments[2]).toBe(lines[2]);
    expect(out.segments[3]).toBe(lines[3]);
  });

  it('asks with the words at fault and the names, then samples once more with what was tried', async () => {
    const engine = chat((id, prompt) => (prompt.includes('already tried') ? 'Phan Bác Nhã đến rồi' : 'Panboya đến rồi'));
    const out = await retryFailingLines(
      { ...zhVi, segments: [line('seg_0001', '潘伯牙到了', 'Pan Boya đến rồi')], documentContext: sheet },
      engine,
    );
    expect(out.repaired).toEqual([{ id: 'seg_0001', before: 'Pan Boya đến rồi', after: 'Phan Bác Nhã đến rồi' }]);
    expect(out.flagged).toEqual([]);
    expect(engine.prompts[0]).toMatch(/words at fault: .*"Boya"/);
    expect(engine.prompts[0]).toContain('names in this line: 潘博雅 = Phan Bác Nhã');
    expect(engine.prompts[0]).toContain('A first fix of these lines still failed the check');
    expect(engine.prompts[1]).toContain('already tried, still wrong (do not repeat): Panboya đến rồi');
  });

  it('rewrites a name read into something else before any voice says it (小东洋, part 18)', async () => {
    const engine = chat(() => 'Bọn lùn Nhật Bản, cút khỏi đây!');
    const out = await retryFailingLines(
      { ...zhVi, segments: [line('seg_0001', '小东洋，滚出去！', 'Tiểu Đông Dương, cút khỏi đây!')] },
      engine,
    );
    expect(out.checked).toBe(1);
    expect(out.repaired).toEqual([
      { id: 'seg_0001', before: 'Tiểu Đông Dương, cút khỏi đây!', after: 'Bọn lùn Nhật Bản, cút khỏi đây!' },
    ]);
    expect(out.flagged).toEqual([]);
    expect(engine.prompts[0]).toMatch(/words at fault: .*"Đông Dương"/);
    expect(engine.prompts[0]).toContain('东洋 → Nhật Bản (or Đông Doanh)');
  });
});
