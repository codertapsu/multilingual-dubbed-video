import { describe, expect, it } from 'vitest';

import { castNames, speakerAddress } from './speakerAddress.js';

describe('the speaker of a line and the pronoun guide on them', () => {
  it('reads a cast entry\'s names, its source names left out', () => {
    expect(castNames('Đường Tăng / Huyền Trang (唐僧 / 玄奘 / 三藏)')).toEqual(['Đường Tăng', 'Huyền Trang']);
    expect(castNames('Mao Doanh – Ty Mệnh Chân Quân (茅盈 / 司命真君)')).toEqual(['Mao Doanh', 'Ty Mệnh Chân Quân']);
    expect(castNames('Thổ Địa (土地)')).toEqual(['Thổ Địa']);
  });

  it('keeps the guide\'s sentences that name the character as a whole word, free text or analysis pairs', () => {
    const free = {
      cast: [{ name: 'Thổ Địa (土地)', speakerId: 'SPEAKER_130' }],
      pronounGuide: "Thổ Địa, sơn thần, hà thần xưng 'tiểu thần', gọi 'Đại Thánh'. Thổ Địa Công là người khác hẳn? Không: Thổ Địachủ không phải tên.",
    };
    expect(speakerAddress('SPEAKER_130', free)).toEqual({
      name: 'Thổ Địa',
      notes: ["Thổ Địa, sơn thần, hà thần xưng 'tiểu thần', gọi 'Đại Thánh'.", 'Thổ Địa Công là người khác hẳn?'],
    });
    const pairs = {
      cast: [{ name: 'Lan', speakerId: 'SPEAKER_01' }],
      pronounGuide: 'Lan → Minh: xưng "em", gọi "anh"; Minh → Lan: xưng "anh", gọi "em"; Hùng → Minh: xưng "tớ", gọi "cậu"',
    };
    expect(speakerAddress('SPEAKER_01', pairs)?.notes).toEqual(['Lan → Minh: xưng "em", gọi "anh";', 'Minh → Lan: xưng "anh", gọi "em";']);
  });

  it('says nothing for a speaker the sheet does not tie to a character', () => {
    expect(speakerAddress('SPEAKER_09', { cast: [{ name: 'Lan', speakerId: 'SPEAKER_01' }], pronounGuide: 'Lan xưng em.' })).toBeUndefined();
    expect(speakerAddress(undefined, { cast: [{ name: 'Lan', speakerId: 'SPEAKER_01' }] })).toBeUndefined();
    expect(speakerAddress('SPEAKER_01', { cast: [{ name: 'Lan', speakerId: 'SPEAKER_01' }] })).toEqual({ name: 'Lan', notes: [] });
  });
});
