/**
 * Names whose character-by-character Hán-Việt reading means something else
 * to Vietnamese viewers: the established Vietnamese name is the one they
 * know. The planner wrote 东洋 as "Đông Dương" (French Indochina to a
 * Vietnamese viewer), 香江 as "Hương Giang" (the river of Huế) and 妈祖 as
 * "Mã Tổ" (claude-dubber, Phong Thủy Thiên Sư, 2026-11-27). Pure.
 *
 * `variants` are the other ways a source writes the name (traditional
 * characters); the prompts name the simplified form.
 */
export const VI_ESTABLISHED_NAMES: readonly {
  source: string;
  variants?: readonly string[];
  use: string;
  never: readonly string[];
  because?: string;
}[] = [
  { source: '东洋', variants: ['東洋'], use: 'Nhật Bản (or Đông Doanh)', never: ['Đông Dương'], because: 'Indochina' },
  { source: '香江', use: 'Hồng Kông', never: ['Hương Giang'], because: 'the river of Huế' },
  // "Mẫu Tổ" stood beside "Ma Tổ" in two lines of part 23 (claude-dubber, 2026-11-28).
  { source: '妈祖', variants: ['媽祖'], use: 'Ma Tổ (or Thiên Hậu)', never: ['Mã Tổ', 'Mụ Tổ', 'Mẫu Tổ'] },
];

/** Each established name as a prompt reads it: `东洋 → Nhật Bản (or Đông Doanh), never "Đông Dương" (Indochina)`. Pure. */
export function viEstablishedNamesCases(): string {
  return VI_ESTABLISHED_NAMES.map(
    (n) => `${n.source} → ${n.use}, never ${n.never.map((w) => `"${w}"`).join(' or ')}${n.because ? ` (${n.because})` : ''}`,
  ).join('; ');
}

/** The rule for a prompt that writes Vietnamese from Chinese: established names over literal readings. Pure. */
export function viEstablishedNamesRule(): string {
  return (
    'A place, people or figure with an established Vietnamese name takes that name, not the character-by-character ' +
    `Hán-Việt reading, above all when the reading means something else to Vietnamese viewers: ${viEstablishedNamesCases()}.`
  );
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A reading as a whole-word, case-insensitive pattern ("Đông Dương", any spacing). */
const NEVER_PATTERNS: readonly { source: readonly string[]; pattern: RegExp }[] = VI_ESTABLISHED_NAMES.flatMap((n) =>
  n.never.map((wrong) => ({
    source: [n.source, ...(n.variants ?? [])],
    pattern: new RegExp(
      `(?<![\\p{L}\\p{M}])${wrong.normalize('NFC').split(/\s+/u).map(escapeRegExp).join('\\s+')}(?![\\p{L}\\p{M}])`,
      'iu',
    ),
  })),
);

/**
 * The readings of a Vietnamese line that {@link VI_ESTABLISHED_NAMES} rules
 * out, for the names its source line holds, as written in the line. The rule
 * was only in the prompts, and the planner still wrote 小东洋 as "Tiểu Đông
 * Dương" in Phong Thủy Thiên Sư part 18 (claude-dubber, 2026-11-29): checked,
 * the repairs fix it before a voice says it. "Đông Dương" for a source that
 * does mean Indochina is left alone. Pure.
 */
export function misreadNames(sourceText: string, line: string): string[] {
  const text = line.normalize('NFC');
  const found: string[] = [];
  for (const { source, pattern } of NEVER_PATTERNS) {
    if (!source.some((s) => sourceText.includes(s))) continue;
    const m = pattern.exec(text);
    if (m) found.push(m[0]);
  }
  return found;
}
