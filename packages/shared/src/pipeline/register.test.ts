import { describe, expect, it } from 'vitest';
import { PERIOD_DRAMA_REGISTER, REGISTER_MAX_ENTRIES, bannedWordsIn, cleanRegisterList, registerRulesOf } from './register.js';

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
