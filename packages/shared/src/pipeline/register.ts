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

/** The rules a character sheet sets: undefined when it bans nothing. Its names and glossary renderings are allowed too. Pure. */
export function registerRulesOf(
  sheet:
    | {
        bannedWords?: readonly string[];
        allowedPhrases?: readonly string[];
        cast?: readonly { name: string }[];
        glossary?: readonly { target: string }[];
      }
    | undefined,
): RegisterRules | undefined {
  const banned = (sheet?.bannedWords ?? []).map((w) => w.trim()).filter((w) => words(w).length > 0);
  if (banned.length === 0) return undefined;
  const allowed = [
    ...(sheet?.allowedPhrases ?? []),
    ...(sheet?.cast ?? []).map((c) => c.name),
    ...(sheet?.glossary ?? []).map((g) => g.target),
  ]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter((p) => words(p).length > 0);
  return { banned, allowed };
}

/** Where a phrase's words stand in a line's words: [start, end) for every occurrence. */
function occurrences(line: readonly string[], phrase: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + phrase.length <= line.length; i++) {
    if (phrase.every((w, k) => line[i + k] === w)) out.push([i, i + phrase.length]);
  }
  return out;
}

/** The banned words a line uses outside its allowed phrases, each once, in the rules' order. Pure. */
export function bannedWordsIn(text: string, rules: RegisterRules | undefined): string[] {
  if (!rules || rules.banned.length === 0) return [];
  const line = words(text);
  if (line.length === 0) return [];
  const excused = rules.allowed.flatMap((p) => occurrences(line, words(p)));
  const found: string[] = [];
  for (const entry of rules.banned) {
    const hit = occurrences(line, words(entry)).some(([s, e]) => !excused.some(([as, ae]) => s >= as && e <= ae));
    if (hit && !found.includes(entry)) found.push(entry);
  }
  return found;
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
