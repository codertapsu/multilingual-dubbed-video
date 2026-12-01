import { describe, expect, it } from 'vitest';
import { PERIOD_DRAMA_REGISTER, registerRulesOf } from '@videodubber/shared';
import {
  checkDubLine,
  describeFlags,
  isPinyinToken,
  isPlausibleVietnameseSyllable,
  pickBestCandidate,
  qualityScore,
  segmentPinyin,
  wordsAtFault,
  wrongScripts,
} from './lineQuality.js';

const zhVi = (sourceText: string) => ({ sourceText, sourceLanguage: 'zh', targetLanguage: 'vi-VN' });

describe('checkDubLine — the lines a zh→vi audit found shipping (2026-11)', () => {
  it('flags Han characters left inside Vietnamese', () => {
    expect(checkDubLine('Khu vực bán hàng của鸿蒙', zhVi('鸿蒙铺'))).toEqual(['wrong-script']);
    expect(checkDubLine('Nguồn năng lượng sau khi Nữ Th娲 vá bầu trời.', zhVi('女娲补天'))).toEqual(['wrong-script']);
    expect(checkDubLine('Ngoài ra, còn có bản "盘古大神".', zhVi('又存有盘古大神的'))).toEqual(['wrong-script']);
  });

  it('flags a Thai combining mark on a Latin letter (Script=Thai, not a Vietnamese tone)', () => {
    expect(checkDubLine('Mุ่ง thẳng đến trời cao', zhVi('直指天庭'))).toEqual(['wrong-script']);
  });

  it('flags pinyin names a Vietnamese voice cannot read as Hán-Việt', () => {
    expect(checkDubLine('Kunlun Xu ngày nào cũng suýt chết.', zhVi('昆仑旭每天都有快死'))).toEqual(['pinyin']);
    expect(checkDubLine('Ông Zhang San thứ', zhVi('张三世'))).toEqual(['pinyin']);
    expect(checkDubLine('Nguồn gốc của Wu Zhi Qi', zhVi('吴之奇本源'))).toEqual(['pinyin']);
    expect(checkDubLine('Na-er-gơ', zhVi('娜尔哥'))).toEqual(['pinyin']);
  });

  it('flags "/" alternatives the voice would read aloud', () => {
    expect(checkDubLine('Cảm ơn thầy/cô', zhVi('谢谢师尊'))).toEqual(['alternatives']);
    expect(checkDubLine('Anh / Em gọi tôi', zhVi('伤我叫'))).toEqual(['alternatives']);
  });

  it('reads a unit rate as a unit, not a hedge', () => {
    for (const line of ['Xe chạy 60 km/h trên đường.', 'Tốc độ 100 km/giờ rồi.', 'Gió thổi 3 m/s.']) {
      expect(checkDubLine(line, zhVi('x')), line).toEqual([]);
    }
  });

  it('flags 4+ words without a single Vietnamese diacritic', () => {
    expect(checkDubLine('Let me go now please', zhVi('让我走'))).toEqual(['no-diacritics']);
    expect(checkDubLine('Anh ta la ai vay', zhVi('他是谁'))).toEqual(['no-diacritics']);
    // Three bare words are fine ("Anh ta đâu" style lines are common).
    expect(checkDubLine('Anh ta cho', zhVi('他给'))).toEqual([]);
    expect(checkDubLine('Toi khong biet gi ca', zhVi('我什么都不知道'))).toEqual(['no-diacritics']);
  });

  it('passes real Vietnamese that needs no mark in the whole line (claude-dubber, 2026-11-28)', () => {
    for (const line of ['Anh em xung quanh.', 'Con xin anh tha', 'Anh em xung quanh OK']) {
      expect(checkDubLine(line, zhVi('周围的兄弟们')), line).toEqual([]);
    }
  });

  it('flags untranslated lines: empty, or the source echoed back', () => {
    expect(checkDubLine('', zhVi('你好'))).toEqual(['untranslated']);
    expect(checkDubLine(undefined, zhVi('你好'))).toEqual(['untranslated']);
    expect(checkDubLine('你干什么', zhVi('你干什么'))).toEqual(['untranslated']);
  });

  it('passes clean Vietnamese, including Hán-Việt names and short bare words', () => {
    for (const line of [
      'Côn Lôn Khư ngày nào cũng suýt chết.',
      'Có mặt!',
      'Ở đâu?',
      'Thanh Long, Chu Tước, Huyền Vũ, Bạch Hổ.',
      'Ta là thần.',
      'Hahaha!',
      'CEO của Long Ma',
      'Tỷ số 1/2 rồi.',
    ]) {
      expect(checkDubLine(line, zhVi('x')), line).toEqual([]);
    }
  });

  it('does not pinyin-check lines translated from other languages (English loanwords are fine)', () => {
    expect(checkDubLine('Chơi game trên Facebook', { sourceText: 'Play games', sourceLanguage: 'en', targetLanguage: 'vi' })).toEqual([]);
  });

  it('leaves the loanwords and brands of a Vietnamese line alone', () => {
    for (const line of [
      'Tối nay chơi game không?',
      'Game này khó quá.',
      'Đi taxi về nhà đi.',
      'Gọi món theo menu nhé.',
      'Hát karaoke với camera mới.',
      'Đôi giày Nike này đẹp đấy.',
      'Xem trên YouTube rồi.',
    ]) {
      expect(checkDubLine(line, zhVi('x')), line).toEqual([]);
    }
    // A Chinese word with a Hán-Việt form is still pinyin.
    expect(checkDubLine('Hắn luyện Taichi mỗi sáng.', zhVi('他每天早上练太极'))).toEqual(['pinyin']);
  });

  it('only checks pinyin in Vietnamese: other languages write Chinese names in it', () => {
    const zhEn = (sourceText: string) => ({ sourceText, sourceLanguage: 'zh', targetLanguage: 'en' });
    expect(checkDubLine('You cannot talk to her like that.', zhEn('你不能这样跟她说话'))).toEqual([]);
    expect(checkDubLine('She is my sister. We win, it is fun.', zhEn('她是我妹妹'))).toEqual([]);
    expect(checkDubLine('Zhang San went to Kunlun.', zhEn('张三去了昆仑'))).toEqual([]);
  });

  it('checks the script for other targets too', () => {
    const enCtx = { sourceText: 'Привет', sourceLanguage: 'ru', targetLanguage: 'en' };
    expect(checkDubLine('Hello, Привет friend', enCtx)).toEqual(['wrong-script']);
    expect(checkDubLine('你好，Anna', { sourceText: 'Hello Anna', sourceLanguage: 'en', targetLanguage: 'zh' })).toEqual([]);
    // Unknown target: only the SOURCE's own script counts as a leak.
    const sw = { sourceText: '你好世界', sourceLanguage: 'zh', targetLanguage: 'sw' };
    expect(wrongScripts('Habari 世界', sw)).toEqual(['Han']);
    expect(wrongScripts('Habari dunia', sw)).toEqual([]);
  });
});

describe('pinyin detection', () => {
  it('segments romanized Chinese, not English loanwords', () => {
    expect(segmentPinyin('kunlun')).toEqual(['kun', 'lun']);
    expect(segmentPinyin('hongmeng')).toEqual(['hong', 'meng']);
    expect(segmentPinyin('video')).toBeUndefined();
    expect(segmentPinyin('internet')).toBeUndefined();
  });

  it('never flags a token that is one written Vietnamese syllable', () => {
    for (const t of ['anh', 'con', 'ta', 'sao', 'long', 'hong', 'chu', 'xu', 'thanh', 'nghe', 'giao', 'quay', 'khuya']) {
      expect(isPlausibleVietnameseSyllable(t), t).toBe(true);
      expect(isPinyinToken(t), t).toBe(false);
    }
  });

  it('flags tokens that break Vietnamese spelling or span several syllables', () => {
    for (const t of ['Kong', 'Zhang', 'Feng', 'Wang', 'Jin', 'Xie', 'Tian', 'Pangu', 'Nuwa', 'Kunlun', 'Wukong', 'Kūnlún']) {
      expect(isPinyinToken(t), t).toBe(true);
    }
  });

  it('leaves acronyms, laughter and diacritic words alone', () => {
    for (const t of ['CEO', 'TV', 'haha', 'hehehe', 'Bắc', 'Ngộ']) expect(isPinyinToken(t), t).toBe(false);
  });

  it('leaves names the world writes in Latin letters, though they read as pinyin (claude-dubber, 2026-11-28)', () => {
    for (const [line, source] of [
      ['Tướng Eisenhower đã đến.', '艾森豪威尔将军来了'],
      ['Đồ quỷ Satan!', '你这个撒旦'],
      ['Hiroshima và Nagasaki đã bị ném bom.', '广岛和长崎被轰炸了'],
      ['Máy bay Zero bay tới rồi.', '零式战机来了'],
      ['Ở Osaka có người chờ ta.', '在大阪有人等我们'],
    ]) {
      expect(checkDubLine(line, zhVi(source)), line).toEqual([]);
    }
  });

  it('still flags a Japanese person named in rōmaji: Hán-Việt is wanted (田中 → Điền Trung)', () => {
    expect(checkDubLine('Tanaka đến rồi.', zhVi('田中来了'))).toEqual(['pinyin']);
    expect(checkDubLine('Đại tá Yamamoto ra lệnh.', zhVi('山本大佐下令'))).toEqual(['pinyin']);
  });
});

describe('scoring and picking candidates', () => {
  it('ranks untranslated worst and alternatives mildest', () => {
    expect(qualityScore(['untranslated'])).toBeGreaterThan(qualityScore(['wrong-script', 'pinyin', 'no-diacritics', 'alternatives']));
    expect(qualityScore([])).toBe(0);
  });

  it('picks the cleanest candidate and keeps the earlier one on a tie', () => {
    const best = pickBestCandidate([
      { text: 'Nữ Th娲', flags: ['wrong-script'] },
      { text: 'Nuwa', flags: ['pinyin'] },
      { text: 'Nữ Oa', flags: [] },
    ]);
    expect(best?.text).toBe('Nữ Oa');
    expect(pickBestCandidate([{ text: 'a/b', flags: ['alternatives'] }, { text: 'c/d', flags: ['alternatives'] }])?.text).toBe('a/b');
  });

  it('describes problems in words a repair prompt can act on', () => {
    expect(describeFlags(['pinyin'], 'vi')).toContain('Hán-Việt');
    expect(describeFlags(['alternatives'], 'vi')).toContain('exactly ONE');
  });
});

describe('a name read into something else (claude-dubber, Phong Thủy Thiên Sư part 18, 2026-11-29)', () => {
  it('flags 小东洋 as "Tiểu Đông Dương", Indochina where the source says Japan', () => {
    expect(checkDubLine('Tiểu Đông Dương, cút khỏi đây!', zhVi('小东洋，滚出去！'))).toEqual(['wrong-name']);
    // Traditional characters, and any case or spacing.
    expect(checkDubLine('Bọn tiểu đông  dương lại đến rồi', zhVi('小東洋又來了'))).toEqual(['wrong-name']);
  });

  it('flags the other established names read literally', () => {
    expect(checkDubLine('Năm đó ở Hương Giang, ta mới hai mươi tuổi', zhVi('那年在香江，我才二十岁'))).toEqual(['wrong-name']);
    expect(checkDubLine('Xin mã tổ phù hộ', zhVi('请妈祖保佑'))).toEqual(['wrong-name']);
    expect(checkDubLine('Mụ Tổ hiển linh rồi', zhVi('媽祖顯靈了'))).toEqual(['wrong-name']);
    // Beside "Ma Tổ" in two lines of Phong Thủy Thiên Sư part 23 (claude-dubber, 2026-11-28).
    expect(checkDubLine('Mẫu Tổ nương nương phù hộ', zhVi('妈祖娘娘保佑'))).toEqual(['wrong-name']);
  });

  it('passes the established names, and "Đông Dương" where the source means it', () => {
    expect(checkDubLine('Bọn lùn Nhật Bản, cút khỏi đây!', zhVi('小东洋，滚出去！'))).toEqual([]);
    expect(checkDubLine('Người Đông Doanh lại đến rồi', zhVi('东洋人又来了'))).toEqual([]);
    expect(checkDubLine('Hồng Kông năm đó', zhVi('那年的香江'))).toEqual([]);
    expect(checkDubLine('Chiến tranh Đông Dương', zhVi('印度支那战争'))).toEqual([]);
  });

  it('is a zh→vi check: other languages and other targets are left alone', () => {
    expect(checkDubLine('Tiểu Đông Dương', { sourceText: '東洋', sourceLanguage: 'ja', targetLanguage: 'vi' })).toEqual([]);
    expect(checkDubLine('The Dong Duong', { sourceText: '东洋', sourceLanguage: 'zh', targetLanguage: 'en' })).toEqual([]);
  });

  it('names the reading at fault and the name to use, and weighs between pinyin and no diacritics', () => {
    expect(wordsAtFault('Bọn tiểu đông dương!', zhVi('小东洋'), ['wrong-name'])).toEqual(['đông dương']);
    const problem = describeFlags(['wrong-name'], 'vi');
    expect(problem).toContain('established Vietnamese name');
    expect(problem).toContain('东洋 → Nhật Bản (or Đông Doanh), never "Đông Dương" (Indochina)');
    expect(problem).toContain('never "Mã Tổ" or "Mụ Tổ"');
    expect(qualityScore(['wrong-name'])).toBeLessThan(qualityScore(['pinyin']));
    expect(qualityScore(['wrong-name'])).toBeGreaterThan(qualityScore(['no-diacritics']));
  });
});

describe('the words at fault (the second repair names them)', () => {
  const ctx = { sourceText: '昆仑墟的鸿蒙', sourceLanguage: 'zh', targetLanguage: 'vi-VN' };
  it('the word with Chinese letters, the pinyin name, the hedge, each as written', () => {
    expect(wordsAtFault('Khu vực của鸿蒙, Kunlun Xu và thầy/cô.', ctx, ['wrong-script', 'pinyin', 'alternatives'])).toEqual([
      'của鸿蒙',
      'Kunlun',
      'thầy/cô',
    ]);
  });
  it('only for the checks that failed; a unit rate is no hedge', () => {
    expect(wordsAtFault('Chạy 60 km/h với Kunlun', ctx, ['alternatives'])).toEqual([]);
    expect(wordsAtFault('Toi khong biet', ctx, ['no-diacritics'])).toEqual([]);
  });
  it('a pinyin name with the romanized words beside it, never the Vietnamese ones (claude-dubber, 2026-11-28)', () => {
    const jp = { sourceText: '神木一太郎来了', sourceLanguage: 'zh', targetLanguage: 'vi-VN' };
    expect(wordsAtFault('Ông Shinomoki Itaro đến rồi.', jp, ['pinyin'])).toEqual(['Shinomoki Itaro']);
    expect(wordsAtFault('Anh Tanaka, đi thôi.', jp, ['pinyin'])).toEqual(['Tanaka']);
    expect(wordsAtFault('Tanaka và Osaka.', jp, ['pinyin'])).toEqual(['Tanaka']);
  });
});

describe('a word the character sheet bans (Tây Du Ký, finding #14)', () => {
  const register = registerRulesOf({
    bannedWords: [...PERIOD_DRAMA_REGISTER.banned],
    allowedPhrases: [...PERIOD_DRAMA_REGISTER.allowed],
    cast: [{ name: 'Tần Hồng Anh' }],
  });
  const ctx = (sourceText: string) => ({ ...zhVi(sourceText), ...(register ? { register } : {}) });

  it('flags the lines left even with the ban in the guide, and names the words', () => {
    expect(checkDubLine('Tôi đây, đạo trưởng.', ctx('贫僧观道长'))).toContain('register');
    expect(checkDubLine('Tôi đi sau.', ctx('俺老猪往后'))).toContain('register');
    expect(checkDubLine('Ý bạn là gì?', ctx('你所谓的真经'))).toContain('register');
    const line = 'Tôi tặng cho bạn chiếc áo và cây gậy này.';
    expect(wordsAtFault(line, ctx('我送你这袈裟和锡杖'), checkDubLine(line, ctx('我送你这袈裟和锡杖')))).toEqual(['tôi', 'bạn']);
  });

  it('passes words that only hold the letters, the allowed phrases and the cast names', () => {
    expect(checkDubLine('Thanh kiếm này của ta.', ctx('这把剑是我的'))).not.toContain('register');
    expect(checkDubLine('Bệ hạ anh minh!', ctx('陛下英明'))).not.toContain('register');
    expect(checkDubLine('Ngươi nở mày nở mặt rồi.', ctx('你风光了'))).not.toContain('register');
    expect(checkDubLine('Tần Hồng Anh đến rồi.', ctx('秦红英来了'))).not.toContain('register');
  });

  it('bans nothing without a sheet that says so', () => {
    expect(checkDubLine('Tôi đi sau.', zhVi('俺老猪往后'))).not.toContain('register');
  });

  it('tells the repair which words and what to say instead', () => {
    const problem = describeFlags(['register'], 'vi-VN', register);
    expect(problem).toContain('"tôi", "chúng tôi", "bạn"');
    expect(problem).toContain('ta, ngươi');
    expect(qualityScore(['register'])).toBeGreaterThan(qualityScore([]));
  });
});
