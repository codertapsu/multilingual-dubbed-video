import { describe, expect, it } from 'vitest';
import { voiceWindowsOf } from './voiceWindows.js';

describe('the windows the original goes down under the voice', () => {
  it('starts a little before each line and ends a little after it', () => {
    expect(voiceWindowsOf([{ startMs: 10_000, playedMs: 2_000 }])).toEqual([{ startMs: 9_850, endMs: 12_300 }]);
  });

  it('makes one dip of lines closer than 0.7 s, and keeps the others apart, in time order', () => {
    expect(
      voiceWindowsOf([
        { startMs: 20_000, playedMs: 1_000 },
        { startMs: 10_000, playedMs: 2_000 },
        // 12.3 s to 12.85 s: a 0.55 s gap, merged.
        { startMs: 13_000, playedMs: 1_500 },
      ]),
    ).toEqual([
      { startMs: 9_850, endMs: 14_800 },
      { startMs: 19_850, endMs: 21_300 },
    ]);
  });

  it('never starts before the video, and leaves out clips that do not play', () => {
    expect(
      voiceWindowsOf([
        { startMs: 50, playedMs: 800 },
        { startMs: 5_000, playedMs: 0 },
        { startMs: Number.NaN, playedMs: 900 },
      ]),
    ).toEqual([{ startMs: 0, endMs: 1_150 }]);
  });
});
