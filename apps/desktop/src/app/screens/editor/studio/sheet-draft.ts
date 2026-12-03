/**
 * The character sheet as the Project tab edits it, and back. Pure.
 *
 * The draft keeps what the form does not show, so a Save never drops it: the
 * speaker each cast entry is (`speakerId`, which casting and the forms of
 * address read) and the speech-to-text corrections an agent wrote. A cast
 * entry's `register` is edited: "Modern speech" (finding B9). The form
 * used to rebuild the sheet from its own fields only, and a Save quietly
 * erased both.
 */
import { PERIOD_DRAMA_REGISTER } from '@videodubber/shared';

import type { TranslationDocContext } from '../../../core/models';

/** Fully-populated editable copy of the translation character sheet. */
export interface CtxDraft {
  synopsis: string;
  pronounGuide: string;
  cast: { name: string; role: string; speakerId?: string; register?: 'modern' | 'period' }[];
  glossary: { source: string; target: string }[];
  /** The words the dub must not use, as typed: comma-separated (finding #14). */
  bannedWords: string;
  /** The phrases that may hold one, as typed. */
  allowedPhrases: string;
  /** Not edited here: kept as they are. */
  corrections?: { heard: string; is: string }[];
}

/** An empty sheet to start from. */
export function emptyCtxDraft(): CtxDraft {
  return { synopsis: '', pronounGuide: '', cast: [{ name: '', role: '' }], glossary: [], bannedWords: '', allowedPhrases: '' };
}

/** The entries of a typed list: split at commas, semicolons and new lines. */
export function splitList(text: string): string[] {
  return text
    .split(/[,;\n]/)
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter((s) => s.length > 0);
}

/** A list as the form shows it. */
export function joinList(list: readonly string[] | undefined): string {
  return (list ?? []).join(', ');
}

/** The typed list with `add` appended, without repeating an entry already there (case aside). */
export function mergeList(text: string, add: readonly string[]): string {
  const out = splitList(text);
  const seen = new Set(out.map((w) => w.normalize('NFC').toLowerCase()));
  for (const w of add) {
    const key = w.normalize('NFC').toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(w);
    }
  }
  return out.join(', ');
}

export function toCtxDraft(ctx: TranslationDocContext): CtxDraft {
  return {
    synopsis: ctx.synopsis ?? '',
    pronounGuide: ctx.pronounGuide ?? '',
    cast: (ctx.cast ?? []).map((c) => ({
      name: c.name,
      role: c.role ?? '',
      ...(c.speakerId ? { speakerId: c.speakerId } : {}),
      ...(c.register ? { register: c.register } : {}),
    })),
    glossary: (ctx.glossary ?? []).map((g) => ({ source: g.source, target: g.target })),
    bannedWords: joinList(ctx.bannedWords),
    allowedPhrases: joinList(ctx.allowedPhrases),
    ...(ctx.corrections?.length ? { corrections: ctx.corrections.map((c) => ({ ...c })) } : {}),
  };
}

/** The sheet to save. An emptied list is sent empty, which removes it. */
export function ctxFromDraft(draft: CtxDraft): TranslationDocContext {
  return {
    synopsis: draft.synopsis,
    pronounGuide: draft.pronounGuide,
    cast: draft.cast.filter((c) => c.name.trim().length > 0),
    glossary: draft.glossary.filter((g) => g.source.trim().length > 0),
    bannedWords: splitList(draft.bannedWords),
    allowedPhrases: splitList(draft.allowedPhrases),
    ...(draft.corrections ? { corrections: draft.corrections } : {}),
  };
}

/** The draft with a period drama's banned words and allowed phrases added to what it has. */
export function withPeriodDrama(draft: CtxDraft): CtxDraft {
  return {
    ...draft,
    bannedWords: mergeList(draft.bannedWords, PERIOD_DRAMA_REGISTER.banned),
    allowedPhrases: mergeList(draft.allowedPhrases, PERIOD_DRAMA_REGISTER.allowed),
  };
}
