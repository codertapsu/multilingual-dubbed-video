import { describe, expect, it } from 'vitest';
import { PERIOD_DRAMA_REGISTER, REGISTER_MAX_ENTRIES, bannedWordsIn, cleanRegisterList, registerHints, registerRulesOf } from './register.js';

const periodDrama = registerRulesOf({
  bannedWords: [...PERIOD_DRAMA_REGISTER.banned],
  allowedPhrases: [...PERIOD_DRAMA_REGISTER.allowed],
  cast: [{ name: 'Tần Hồng Anh' }],
  glossary: [{ target: 'Anh Vũ Điện' }],
});

describe('the words a character sheet bans (finding #14)', () => {
  it('finds the modern forms of address Tây Du Ký kept, each once, in the rules order', () => {
    expect(bannedWordsIn('Tôi tặng cho bạn chiếc áo và cây gậy này. Tôi đi.', periodDrama)).toEqual(['tôi', 'bạn']);
    expect(bannedWordsIn('Chúng tôi đến rồi.', periodDrama)).toEqual(['tôi', 'chúng tôi']);
    expect(bannedWordsIn('Chúng mày đứng lại!', periodDrama)).toEqual(['chúng mày']);
  });

  it('matches words, never letters inside a word', () => {
    expect(bannedWordsIn('Thanh kiếm này của ta, ngươi cầm lấy.', periodDrama)).toEqual([]);
    expect(bannedWordsIn('Đêm nay trăng sáng.', periodDrama)).toEqual([]);
  });

  it('excuses the allowed phrases, the cast names and the glossary renderings', () => {
    // claude-dubber's false hits on part 2: 英明, and "mày" the eyebrow.
    expect(bannedWordsIn('Bệ hạ anh minh!', periodDrama)).toEqual([]);
    expect(bannedWordsIn('Hôm nay ngươi nở mày nở mặt rồi.', periodDrama)).toEqual([]);
    expect(bannedWordsIn('Tần Hồng Anh đến Anh Vũ Điện.', periodDrama)).toEqual([]);
    expect(bannedWordsIn('Hắn là bề tôi trung thành, bạn bè khắp thiên hạ.', periodDrama)).toEqual([]);
    // An allowed phrase excuses only the words inside it.
    expect(bannedWordsIn('Anh hùng như anh thì hiếm.', periodDrama)).toEqual(['anh']);
  });

  it('reads case and composed or decomposed letters alike', () => {
    const decomposed = 'TÔI đi sau.'.normalize('NFD');
    expect(bannedWordsIn(decomposed, periodDrama)).toEqual(['tôi']);
    const rules = registerRulesOf({ bannedWords: ['tôi'.normalize('NFD')] });
    expect(bannedWordsIn('Tôi đây.', rules)).toEqual(['tôi'.normalize('NFD')]);
  });

  it('bans nothing without banned words', () => {
    expect(registerRulesOf(undefined)).toBeUndefined();
    expect(registerRulesOf({ allowedPhrases: ['anh hùng'], cast: [{ name: 'Anh' }] })).toBeUndefined();
    expect(registerRulesOf({ bannedWords: [' ', '...'] })).toBeUndefined();
    expect(bannedWordsIn('Tôi đi.', undefined)).toEqual([]);
  });

  it('keeps a list tidy: trimmed, spaces collapsed, no repeats case aside, at most 200', () => {
    expect(cleanRegisterList([' tôi ', 'Tôi', 'chúng   tôi', '', 3, '…', 'bạn'])).toEqual(['tôi', 'chúng tôi', 'bạn']);
    expect(cleanRegisterList([])).toBeUndefined();
    expect(cleanRegisterList('tôi')).toBeUndefined();
    const many = Array.from({ length: 300 }, (_, i) => `từ${i}`);
    expect(cleanRegisterList(many)).toHaveLength(REGISTER_MAX_ENTRIES);
  });
});

describe('a modern character among period people (finding B9)', () => {
  // Xuyên Không Về Đại Tống: the time travellers say "tôi" and "anh" on purpose.
  const sheet = {
    bannedWords: [...PERIOD_DRAMA_REGISTER.banned],
    cast: [
      { name: 'Lâm Chiêu', speakerId: 'SPEAKER_01', register: 'modern' },
      { name: 'Lâm Chiêu', speakerId: 'SPEAKER_07' },
      { name: 'Chu Hậu Đức', speakerId: 'SPEAKER_02', register: 'period' },
    ],
  };
  const rules = registerRulesOf(sheet);

  it('exempts every speaker id of a character marked modern, and no one else', () => {
    expect(rules?.exempt).toEqual(['SPEAKER_01', 'SPEAKER_07']);
    expect(bannedWordsIn('Tôi định đi Tần Châu.', rules, 'SPEAKER_01')).toEqual([]);
    expect(bannedWordsIn('Anh cứ yên tâm.', rules, 'SPEAKER_07')).toEqual([]);
    // Chu Hậu Đức's "俺想着…" came out "Tôi định…": still a hit.
    expect(bannedWordsIn('Tôi định để chỗ đó cho các ngươi.', rules, 'SPEAKER_02')).toEqual(['tôi']);
    // A line nobody is known to say keeps the sheet's rule.
    expect(bannedWordsIn('Tôi định đi.', rules)).toEqual(['tôi']);
    expect(registerRulesOf({ ...sheet, cast: sheet.cast.map(({ register: _r, ...c }) => c) })?.exempt).toBeUndefined();
  });
});

describe('a part of a name excuses a longer name (finding B4)', () => {
  const rules = registerRulesOf({ bannedWords: ['anh', 'tôi'], glossary: [{ target: 'Thánh Anh Đại Vương' }], cast: [{ name: 'Tần Hồng Anh' }] });

  it(`excuses "Ngưu Thánh Anh" by the glossary's "Thánh Anh Đại Vương", as the name writes it`, () => {
    expect(bannedWordsIn('Ngưu Thánh Anh đến rồi.', rules)).toEqual([]);
    expect(bannedWordsIn('Hồng Anh, lại đây.', rules)).toEqual([]);
  });

  it('never a pronoun beside a word of a name: lower case, or a comma between', () => {
    expect(bannedWordsIn('Thánh, anh đi đâu vậy?', rules)).toEqual(['anh']);
    expect(bannedWordsIn('Mặt đỏ hồng anh vẫn cười.', rules)).toEqual(['anh']);
    expect(bannedWordsIn('Đại Vương, tôi về rồi.', rules)).toEqual(['tôi']);
  });
});

describe('what a repair is told to say instead (findings B3/B5/B7)', () => {
  it('gives each banned word its period forms, as the line says it', () => {
    const hints = registerHints('Nghe anh nói vậy, tôi yên tâm rồi.', ['tôi', 'anh'], '', 'zh');
    expect(hints).toEqual([
      expect.stringMatching(/^"tôi" → ta, or the speaker's own humble form/),
      expect.stringMatching(/^"anh" → huynh, ngươi/),
    ]);
    // "Anh ta" for 他: the third person's forms, not the "you" ones.
    expect(registerHints('Anh ta đi rồi.', ['anh'], '他走了', 'zh')).toEqual(['"anh ta" → hắn, y', '他 → "hắn, y"']);
  });

  it(`reads the period form of the source's own words of address, longer first`, () => {
    expect(registerHints('Tôi xin cảm tạ.', ['tôi'], '贫僧多谢施主', 'zh')).toContain('贫僧 → "bần tăng"');
    expect(registerHints('Cậu ơi!', ['cậu'], '舅舅！', 'zh')).toContain('舅舅 → "cữu cữu"');
    const they = registerHints('Bọn anh ta đi rồi.', ['anh'], '他们走了', 'zh');
    expect(they).toContain('他们 → "bọn họ, bọn chúng"');
    expect(they.some((h) => h.startsWith('他 →'))).toBe(false);
    // Only for a Chinese source.
    expect(registerHints('Tôi đi.', ['tôi'], '贫僧', 'ja')).toEqual([expect.stringMatching(/^"tôi"/)]);
  });
});

