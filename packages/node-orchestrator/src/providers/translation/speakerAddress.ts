/**
 * Who says a line, and what the character sheet's pronoun guide says of them,
 * under the line itself, for the repair of a line that used a word the story
 * rules out (the `register` check, shared pipeline/register.ts).
 *
 * The whole guide is in every prompt's header, and still a repair of Đường
 * Tăng's line to a ghost kept "tôi" twice: "Ông cảm ơn tôi đã giúp linh hồn,
 * còn ông thì sao?" (Tây Du Ký part 4, seg_0727; claude-dubber, 2026-12-01).
 * The line said only "(SPEAKER_100)", and the guide's sentence on Đường Tăng
 * ("… xưng 'bần tăng', gọi … thí chủ …") sat a page above it. The guide is free
 * text when the user or an agent writes it, and "A → B: xưng …, gọi …" pairs
 * when the analysis does: either way its sentences that name the speaker's
 * character are what the line needs. Pure.
 */
import type { TranslationDocContext } from '@videodubber/shared';

/** At most this many of the guide's sentences per line, and this many characters. */
const MAX_NOTES = 6;
const MAX_NOTES_CHARS = 700;

export interface SpeakerAddress {
  /** The character, as the cast names it (its other names after " / "). */
  name: string;
  /** The guide's sentences that name the character, in the guide's order. */
  notes: string[];
}

/** A cast entry's names: "Đường Tăng / Huyền Trang (唐僧 / 玄奘)" gives Đường Tăng and Huyền Trang. */
export function castNames(name: string): string[] {
  return name
    .replace(/\s*[(（][^)）]*[)）]/gu, '')
    .split(/\s*\/\s*|\s+[–—-]\s+/u)
    .map((n) => n.trim())
    .filter((n) => n.length > 1);
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The name as a whole word of the sentence, not inside a longer one. */
function names(sentence: string, name: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{M}\\p{N}])`, 'u').test(sentence);
}

/** The speaker's character and the guide's sentences on them, or undefined when the sheet ties no character to the speaker. */
export function speakerAddress(speakerId: string | undefined, context: TranslationDocContext | undefined): SpeakerAddress | undefined {
  if (!speakerId) return undefined;
  const who = context?.cast?.find((c) => c.speakerId === speakerId);
  if (!who) return undefined;
  const aliases = castNames(who.name);
  if (aliases.length === 0) return undefined;
  const sentences = (context?.pronounGuide ?? '')
    .split(/(?<=[.;!?])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const notes: string[] = [];
  let chars = 0;
  for (const sentence of sentences) {
    if (!aliases.some((a) => names(sentence, a))) continue;
    if (notes.length >= MAX_NOTES || chars + sentence.length > MAX_NOTES_CHARS) break;
    notes.push(sentence);
    chars += sentence.length;
  }
  return { name: aliases.join(' / '), notes };
}
