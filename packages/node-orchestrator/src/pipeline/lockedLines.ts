/**
 * The lines a translation keeps as they are: the user's (or an agent's)
 * locked translations. Pure.
 */
import type { TranscriptSegment } from '@videodubber/shared';

/**
 * The saved translations a new translation must not touch, by line id: a
 * locked line of the saved translation whose source line is still there,
 * with the same id and the same words, and has its text. A line whose words
 * changed (transcribed again, corrected) is translated again: its lock was
 * for other words.
 *
 * A part rebuilt with 41 more lines had all 427 translations saved and
 * locked, then continued at its translation step, which translated every
 * line again from the source and would have thrown them away (claude-dubber,
 * 2026-11-30).
 */
export function lockedTranslations(
  source: readonly Pick<TranscriptSegment, 'id' | 'sourceText'>[],
  saved: readonly TranscriptSegment[],
): Map<string, TranscriptSegment> {
  const words = new Map(source.map((s) => [s.id, s.sourceText.trim()]));
  const kept = new Map<string, TranscriptSegment>();
  for (const line of saved) {
    if (line.locked !== true || !(line.translatedText ?? '').trim()) continue;
    if (words.get(line.id) !== line.sourceText.trim()) continue;
    kept.set(line.id, line);
  }
  return kept;
}
