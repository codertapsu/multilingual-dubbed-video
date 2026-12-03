import { describe, expect, it } from 'vitest';

import { ctxFromDraft, emptyCtxDraft, mergeList, splitList, toCtxDraft, withPeriodDrama } from './sheet-draft';

describe('the character sheet form', () => {
  it('saves what it does not show: the cast speaker ids and the corrections', () => {
    // A Save from the form used to rebuild the sheet from its own fields and
    // erase both (casting and the forms of address read the speaker ids).
    const sheet = {
      synopsis: 'Đường đi thỉnh kinh.',
      cast: [{ name: 'Tôn Ngộ Không', role: 'đệ tử', speakerId: 'SPEAKER_03' }],
      corrections: [{ heard: '枪人', is: '羌人' }],
      glossary: [{ source: '紧箍', target: 'Kim cô' }],
      pronounGuide: 'Ngộ Không → Đường Tăng: xưng "con", gọi "sư phụ"',
      bannedWords: ['tôi', 'bạn'],
      allowedPhrases: ['anh hùng'],
    };
    const saved = ctxFromDraft(toCtxDraft(sheet));
    expect(saved.cast).toEqual(sheet.cast);
    expect(saved.corrections).toEqual(sheet.corrections);
    expect(saved.bannedWords).toEqual(['tôi', 'bạn']);
    expect(saved.allowedPhrases).toEqual(['anh hùng']);
  });

  it('keeps a character marked as speaking modern Vietnamese through a Save (B9)', () => {
    const cast = [
      { name: 'Lâm Chiêu', role: 'người xuyên không', speakerId: 'SPEAKER_01', register: 'modern' as const },
      { name: 'Chu Hậu Đức', role: 'lý chính', speakerId: 'SPEAKER_02' },
    ];
    const draft = toCtxDraft({ cast });
    expect(draft.cast[0]!.register).toBe('modern');
    expect(ctxFromDraft(draft).cast).toEqual(cast);
    // Unticked in the form: the mark goes.
    draft.cast[0]!.register = undefined;
    expect(ctxFromDraft(draft).cast![0]!.register).toBeUndefined();
  });

  it('reads the lists as typed: commas, semicolons or lines, spaces tidied', () => {
    expect(splitList('tôi,  chúng   tôi ;bạn\n\n em ,')).toEqual(['tôi', 'chúng tôi', 'bạn', 'em']);
    expect(splitList('  ')).toEqual([]);
  });

  it('removes a list emptied in the form', () => {
    const draft = { ...toCtxDraft({ bannedWords: ['tôi'] }), bannedWords: ' ' };
    expect(ctxFromDraft(draft).bannedWords).toEqual([]);
  });

  it('fills in a period drama without repeating what is there or dropping the user entries', () => {
    const draft = { ...emptyCtxDraft(), bannedWords: 'Tôi, ngài', allowedPhrases: 'tinh anh' };
    const filled = withPeriodDrama(draft);
    const banned = splitList(filled.bannedWords);
    expect(banned.slice(0, 2)).toEqual(['Tôi', 'ngài']);
    expect(banned.filter((w) => w.toLowerCase() === 'tôi')).toHaveLength(1);
    expect(banned).toContain('bạn');
    expect(splitList(filled.allowedPhrases)).toContain('anh minh');
    expect(splitList(filled.allowedPhrases).filter((p) => p === 'tinh anh')).toHaveLength(1);
    // Twice is once.
    expect(withPeriodDrama(filled)).toEqual(filled);
  });

  it('merges a list case aside', () => {
    expect(mergeList('Anh Hùng', ['anh hùng', 'tôi luyện'])).toBe('Anh Hùng, tôi luyện');
  });
});
