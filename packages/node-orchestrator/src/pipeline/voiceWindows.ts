/**
 * Where the dub's voice plays, for the mix to lower the original under it
 * (media-worker mix.ts `voiceWindows`).
 *
 * End users could not hear dubbed lines (2026-11-29). The original used to go
 * down under a line by as much as the line was loud (a compressor keyed by
 * the voice), so a quiet line over a loud scene stood only 1-4 LU above the
 * original's own dialogue, and pauses inside a line let it straight back.
 * Lowered by a set depth over each line's own window instead, the quietest
 * line stood 13-18 LU above it on three series.
 *
 * Each clip's window starts a little before it and ends a little after (the
 * original is down when the first syllable comes, and stays down through its
 * last), and windows closer than VOICE_WINDOW_MERGE_MS make one: through a
 * conversation the original stays down instead of bobbing up between lines.
 * Pure.
 */

/** The original is down this long before a line's voice starts (ms). */
export const VOICE_WINDOW_PRE_MS = 150;
/** ...and stays down this long after it ends (ms). */
export const VOICE_WINDOW_POST_MS = 300;
/** Lines closer than this (ms, window to window) share one dip of the original. */
export const VOICE_WINDOW_MERGE_MS = 700;

/** Where a clip plays on the timeline: its start, and how long it plays (after any stretch). */
export interface PlayedClip {
  startMs: number;
  playedMs: number;
}

/** The merged windows of the dub's voice, in time order. Pure. */
export function voiceWindowsOf(clips: readonly PlayedClip[]): { startMs: number; endMs: number }[] {
  const windows: { startMs: number; endMs: number }[] = [];
  const ordered = clips
    .filter((c) => Number.isFinite(c.startMs) && Number.isFinite(c.playedMs) && c.playedMs > 0)
    .map((c) => ({ startMs: Math.max(0, c.startMs - VOICE_WINDOW_PRE_MS), endMs: c.startMs + c.playedMs + VOICE_WINDOW_POST_MS }))
    .sort((a, b) => a.startMs - b.startMs);
  for (const w of ordered) {
    const last = windows.at(-1);
    if (last && w.startMs - last.endMs < VOICE_WINDOW_MERGE_MS) last.endMs = Math.max(last.endMs, w.endMs);
    else windows.push({ ...w });
  }
  return windows.map((w) => ({ startMs: Math.round(w.startMs), endMs: Math.round(w.endMs) }));
}
