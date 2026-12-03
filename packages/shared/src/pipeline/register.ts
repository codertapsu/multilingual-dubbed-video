/**
 * Words a story's dub must not use, and the phrases that may hold them: the
 * character sheet's `bannedWords` and `allowedPhrases`.
 *
 * A pronoun guide in the prompt was not enough. Tây Du Ký part 1 came out with
 * "tôi", "bạn", "anh" and "em" in 41 of its 991 lines, a period drama where
 * Quan Âm said "Tôi tặng cho bạn chiếc áo và cây gậy này", and no check
 * flagged one (claude-dubber, 2026-12-01, finding #14). A line that uses a
 * banned word is flagged `register` and goes to the repair pass like a pinyin
 * name.
 *
 * Words, not letters: a banned "anh" never matches inside "thanh". An allowed
 * phrase ("anh hùng") holds one without a hit, and so do the sheet's own names
 * ("Tần Hồng Anh") and glossary renderings. Pure.
 */

export interface RegisterRules {
  /** Words or phrases the dub must not use: "tôi", "chúng tôi". */
  banned: readonly string[];
  /** Phrases that hold a banned word and are fine: "anh hùng", the cast's names. */
  allowed: readonly string[];
  /**
   * Speaker ids whose lines the banned words do not apply to: the cast marked
   * `register: 'modern'`. Xuyên Không Về Đại Tống's modern team says "tôi" and
   * "anh" on purpose among Song-era people (finding B9).
   */
  exempt?: readonly string[];
  /** The cast's names and the glossary's renderings, whose parts excuse a longer name ({@link bannedWordsIn}). */
  names?: readonly string[];
}

/**
 * What a period drama (cổ trang) usually rules out, offered to fill the sheet
 * in with: the modern forms of address, and the common words that hold one of
 * them without being one. Every entry stays editable.
 *
 * The allowed list is where a plain word search goes wrong: claude-dubber's
 * search over Tây Du Ký part 2 hit "anh minh" (英明) as an "anh". "Mày" is
 * left out on purpose: "nhíu mày", "nở mày nở mặt" and "đấng mày râu" are
 * words of the era, so only the "chúng mày" a period drama says "bọn bay" for
 * is banned.
 */
export const PERIOD_DRAMA_REGISTER: { banned: readonly string[]; allowed: readonly string[] } = {
  banned: ['tôi', 'chúng tôi', 'bạn', 'các bạn', 'anh', 'em', 'chị', 'cậu', 'chúng mày'],
  allowed: [
    // Sino-Vietnamese words with 英 "anh" in them.
    'anh hùng',
    'anh minh',
    'anh dũng',
    'anh tài',
    'anh linh',
    'anh hào',
    'anh tuấn',
    'anh khí',
    'anh kiệt',
    'tinh anh',
    // "Tôi" as forging, a servant, a subject of the throne.
    'tôi luyện',
    'tôi tớ',
    'bề tôi',
    'bầy tôi',
    'vua tôi',
    'tôi trung',
    'tôi ngay',
    'tôi hiền',
    // "Bạn" as a friend, not as "you".
    'bạn bè',
    'bạn hữu',
    'bạn cũ',
    'kết bạn',
    'làm bạn',
    'bạn đồng hành',
  ],
};

/** The most entries a sheet keeps in each list. */
export const REGISTER_MAX_ENTRIES = 200;

/** A line's words: lower case, letters, marks and digits; punctuation and spaces split them. */
function words(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * The rules a character sheet sets: undefined when it bans nothing. Its names
 * and glossary renderings are allowed too, and the speakers of the cast marked
 * `register: 'modern'` are exempt: every speaker id of a character, when one
 * of its entries is marked. Pure.
 */
export function registerRulesOf(
  sheet:
    | {
        bannedWords?: readonly string[];
        allowedPhrases?: readonly string[];
        cast?: readonly { name: string; speakerId?: string; register?: string }[];
        glossary?: readonly { target: string }[];
      }
    | undefined,
): RegisterRules | undefined {
  const banned = (sheet?.bannedWords ?? []).map((w) => w.trim()).filter((w) => words(w).length > 0);
  if (banned.length === 0) return undefined;
  const cleanPhrases = (list: readonly unknown[]): string[] =>
    list.map((p) => (typeof p === 'string' ? p.trim() : '')).filter((p) => words(p).length > 0);
  const cast = sheet?.cast ?? [];
  const names = cleanPhrases([...cast.map((c) => c.name), ...(sheet?.glossary ?? []).map((g) => g.target)]);
  const allowed = [...cleanPhrases(sheet?.allowedPhrases ?? []), ...names];
  const nameKey = (name: string): string => words(name).join(' ');
  const modern = new Set(cast.filter((c) => c.register === 'modern').map((c) => nameKey(c.name)));
  const exempt = [
    ...new Set(cast.filter((c) => typeof c.speakerId === 'string' && modern.has(nameKey(c.name))).map((c) => c.speakerId!.trim())),
  ];
  return { banned, allowed, ...(exempt.length > 0 ? { exempt } : {}), ...(names.length > 0 ? { names } : {}) };
}

/** A line's words as written (case kept), each with whether only spaces part it from the word before. */
function writtenWords(text: string): { word: string; joined: boolean }[] {
  const nfc = text.normalize('NFC');
  const out: { word: string; joined: boolean }[] = [];
  let end = -1;
  for (const m of nfc.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    out.push({ word: m[0], joined: end >= 0 && /^\s+$/u.test(nfc.slice(end, m.index)) });
    end = m.index + m[0].length;
  }
  return out;
}

/**
 * Where a part of a name stands in a line, [start, end) in words: two words
 * or more of the name in a row, written as the name writes them (capitals
 * included), only spaces between. "Ngưu Thánh Anh" holds "Thánh Anh" of the
 * glossary's "Thánh Anh Đại Vương", so its "Anh" is a name, not "you" (finding
 * B4, flagged twice and voiced as it was); "thánh anh" or "Thánh, anh" is not.
 */
function namePartSpans(text: string, names: readonly string[]): [number, number][] {
  if (names.length === 0) return [];
  const line = writtenWords(text);
  const out: [number, number][] = [];
  for (const name of names) {
    const parts = writtenWords(name).map((w) => w.word);
    if (parts.length < 2) continue;
    for (let i = 0; i + 1 < line.length; i++) {
      for (let k = 0; k + 1 < parts.length; k++) {
        let n = 0;
        while (i + n < line.length && k + n < parts.length && line[i + n]!.word === parts[k + n] && (n === 0 || line[i + n]!.joined)) n++;
        if (n >= 2) out.push([i, i + n]);
      }
    }
  }
  return out;
}

/** Where a phrase's words stand in a line's words: [start, end) for every occurrence. */
function occurrences(line: readonly string[], phrase: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + phrase.length <= line.length; i++) {
    if (phrase.every((w, k) => line[i + k] === w)) out.push([i, i + phrase.length]);
  }
  return out;
}

/**
 * The banned words a line uses outside its allowed phrases and its names'
 * parts, each once, in the rules' order. None in a line of an exempt speaker
 * (the cast marked modern). Pure.
 */
export function bannedWordsIn(text: string, rules: RegisterRules | undefined, speakerId?: string): string[] {
  if (!rules || rules.banned.length === 0) return [];
  if (speakerId !== undefined && rules.exempt?.includes(speakerId)) return [];
  const line = words(text);
  if (line.length === 0) return [];
  const excused = [...rules.allowed.flatMap((p) => occurrences(line, words(p))), ...namePartSpans(text, rules.names ?? [])];
  const found: string[] = [];
  for (const entry of rules.banned) {
    const hit = occurrences(line, words(entry)).some(([s, e]) => !excused.some(([as, ae]) => s >= as && e <= ae));
    if (hit && !found.includes(entry)) found.push(entry);
  }
  return found;
}

/**
 * What a modern word of address is in a period drama, for a repair to put in
 * its place. Told only the sheet's whole list and "ta, ngươi, huynh…", the
 * repairs kept "tôi", "anh ta" for 他 and "cậu" for 舅舅 in 0-5 lines of every
 * Tây Du Ký part (findings B3/B5/B7). Longer first: "anh ta" before "anh".
 */
export const PERIOD_FORMS: readonly (readonly [string, string])[] = [
  ['chúng tôi', 'chúng ta, bọn ta'],
  ['các bạn', 'các ngươi, chư vị'],
  ['chúng mày', 'bọn bay, các ngươi'],
  ['anh ta', 'hắn, y'],
  ['anh ấy', 'hắn, y'],
  ['cô ta', 'nàng, ả'],
  ['cô ấy', 'nàng'],
  ['chị ta', 'nàng, thị'],
  ['chị ấy', 'nàng, thị'],
  ['tôi', "ta, or the speaker's own humble form (tại hạ, tiểu nhân, bần tăng, lão phu, thiếp, nô tỳ)"],
  ['bạn', 'ngươi, huynh đài, cô nương, các hạ'],
  ['anh', 'huynh, ngươi, chàng (to a husband or lover)'],
  ['em', 'muội, đệ, nàng (to a wife or lover)'],
  ['chị', 'tỷ, tỷ tỷ'],
  ['cậu', 'ngươi, công tử (舅 is cữu cữu)'],
];

/**
 * How a Chinese source's own words of address and kin read in a period dub,
 * told to a repair whose line's source has them: Đường Tăng's 贫僧 stayed
 * "tôi" through both repairs (seg_0727, B3). Longer first: 他们 before 他.
 */
export const ZH_PERIOD_TERMS: readonly (readonly [string, string])[] = [
  ['他们', 'bọn họ, bọn chúng'],
  ['她们', 'các nàng'],
  ['贫僧', 'bần tăng'],
  ['老衲', 'lão nạp'],
  ['贫道', 'bần đạo'],
  ['在下', 'tại hạ'],
  ['小人', 'tiểu nhân'],
  ['本王', 'bổn vương'],
  ['本宫', 'bổn cung'],
  ['哀家', 'ai gia'],
  ['臣妾', 'thần thiếp'],
  ['妾身', 'thiếp'],
  ['老夫', 'lão phu'],
  ['老身', 'lão thân'],
  ['晚辈', 'vãn bối'],
  ['本座', 'bổn tọa'],
  ['奴婢', 'nô tỳ'],
  ['末将', 'mạt tướng'],
  ['下官', 'hạ quan'],
  ['本官', 'bổn quan'],
  ['舅舅', 'cữu cữu'],
  ['舅父', 'cữu phụ'],
  ['舅母', 'cữu mẫu'],
  ['小妹', 'tiểu muội'],
  ['妹妹', 'muội muội'],
  ['姐姐', 'tỷ tỷ'],
  ['兄长', 'huynh trưởng'],
  ['兄台', 'huynh đài'],
  ['阁下', 'các hạ'],
  ['施主', 'thí chủ'],
  ['姑娘', 'cô nương'],
  ['公子', 'công tử'],
  ['娘子', 'nương tử'],
  ['相公', 'tướng công'],
  ['夫君', 'phu quân'],
  ['朕', 'trẫm'],
  ['俺', 'ta'],
  ['他', 'hắn, y'],
  ['她', 'nàng'],
];

/**
 * What to tell a repair of a line that uses banned words (`found`, from
 * {@link bannedWordsIn}): each such word's period forms, as the line says it
 * ("anh ta" when it says that), and the period reading of the source's own
 * words of address when the source is Chinese. Empty when there is nothing
 * particular to say. Pure.
 */
export function registerHints(text: string, found: readonly string[], sourceText: string, sourceLanguage: string): string[] {
  const out: string[] = [];
  if (found.length > 0) {
    const line = words(text);
    const faulty = new Set(found.flatMap((f) => words(f)));
    const used = new Set<number>();
    for (const [modern, period] of PERIOD_FORMS) {
      const phrase = words(modern);
      if (!phrase.some((w) => faulty.has(w))) continue;
      let hit = false;
      for (const [s, e] of occurrences(line, phrase)) {
        if ([...Array(e - s).keys()].some((k) => used.has(s + k))) continue;
        for (let k = s; k < e; k++) used.add(k);
        hit = true;
      }
      if (hit) out.push(`"${modern}" → ${period}`);
    }
  }
  if (/^(zh|yue|cmn)/i.test(sourceLanguage)) {
    let rest = sourceText;
    for (const [term, period] of ZH_PERIOD_TERMS) {
      if (!rest.includes(term)) continue;
      rest = rest.split(term).join(' ');
      out.push(`${term} → "${period}"`);
    }
  }
  return out;
}

/**
 * A list as a sheet keeps it: trimmed, empty entries and repeats dropped
 * (case aside), at most {@link REGISTER_MAX_ENTRIES}. Undefined when nothing is
 * left. Pure.
 */
export function cleanRegisterList(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const entry = item.trim().replace(/\s+/g, ' ').slice(0, 80);
    const key = entry.normalize('NFC').toLowerCase();
    if (words(entry).length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= REGISTER_MAX_ENTRIES) break;
  }
  return out.length > 0 ? out : undefined;
}
