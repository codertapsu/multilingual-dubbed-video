import { describe, expect, it } from 'vitest';
import type { PipelineStepId, PipelineStepState } from '@videodubber/shared';

import { learnedPace, runEtaSeconds, stepEtaSeconds, stepPaceOf, typicalPace, type StepPace } from './eta.js';

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const done = (id: PipelineStepId, fromMin: number, toMin: number, extra: Partial<PipelineStepState> = {}) => ({
  id,
  status: 'completed' as const,
  startedAt: at(fromMin),
  finishedAt: at(toMin),
  ...extra,
});

describe('what each step takes, learned from the series\' finished parts (claude-dubber, 2026-12-01, finding #19)', () => {
  it('per minute of video, its waits for the graphics card left out', () => {
    const pace = stepPaceOf(
      [
        // 90 min, 30 of them waiting for the card: an hour of work for 60 min of video.
        done('translation', 0, 90, { waitedMs: 30 * 60_000 }),
        done('render', 100, 105),
      ],
      60,
    );
    expect(pace).toEqual({ translation: 60, render: 5 });
  });

  it('keeps what a step worked when a later run skipped it as done, and nothing from the skip\'s own times', () => {
    // A re-render skips every step before the mix: its finish moves to the skip, what it worked stays.
    expect(stepPaceOf([{ id: 'tts', status: 'skipped', startedAt: at(0), finishedAt: at(600), workedMs: 20 * 60_000 }, done('render', 600, 605)], 60)).toEqual({
      tts: 20,
      render: 5,
    });
    // Skipped before `workedMs` was kept: its times span the days to the skip.
    expect(stepPaceOf([{ id: 'tts', status: 'skipped', startedAt: at(0), finishedAt: at(600) }], 60)).toEqual({});
    // What it worked wins over the times.
    expect(stepPaceOf([done('tts', 0, 50, { workedMs: 20 * 60_000 })], 60)).toEqual({ tts: 20 });
    expect(stepPaceOf([{ id: 'tts', status: 'running', startedAt: at(0) }], 60)).toEqual({});
    expect(stepPaceOf([done('render', 0, 5)], 0)).toEqual({});
  });

  it('a step with nothing to do took no time: that is its pace, not a gap', () => {
    expect(stepPaceOf([done('refine', 5, 5)], 60)).toEqual({ refine: 0 });
  });

  it('counts a step taken up after a pause for the share its last stretch did, half or more', () => {
    // Taken up at 40 %: 36 min for the other 60 % is an hour's step.
    expect(stepPaceOf([done('refine', 0, 36, { resumedAtPercent: 40 })], 60)).toEqual({ refine: 60 });
    // Taken up at 80 %: too little of the step to tell.
    expect(stepPaceOf([done('alignment', 0, 1, { resumedAtPercent: 80 })], 60)).toEqual({});
  });

  it('learns a step from the runs that measured it when any did: older times hold their waits for the card', () => {
    const measured = { steps: [done('translation', 0, 90, { workedMs: 60 * 60_000 })], videoMinutes: 60 };
    // Finished before `workedMs` was kept: two hours each, waits and all.
    const older = { steps: [done('translation', 0, 120), done('tts', 120, 140)], videoMinutes: 60 };
    expect(learnedPace([measured, older, older])).toEqual({ translation: 60, tts: 20 });
    // Nothing measured yet: the times are all there is.
    expect(learnedPace([older])).toEqual({ translation: 120, tts: 20 });
  });

  it('takes, step by step, the median of the latest runs that did it', () => {
    expect(typicalPace([{ translation: 60 }, { translation: 70, tts: 20 }, { translation: 50 }])).toEqual({ translation: 60, tts: 20 });
    expect(typicalPace([{ render: 4 }, { render: 6 }])).toEqual({ render: 5 });
    // Most recent first: older runs (another engine, another month) fall out.
    const runs: StepPace[] = [...Array.from({ length: 8 }, () => ({ translation: 60 })), { translation: 600 }, { translation: 600 }];
    expect(typicalPace(runs).translation).toBe(60);
    expect(typicalPace([{ translation: 1 }, { translation: 3 }, { translation: 100 }], 2).translation).toBe(2);
    expect(typicalPace([])).toEqual({});
  });
});

describe('the time left, step by step', () => {
  const minutes = 60;
  // What the series' parts took per minute of video: an hour to translate, 40 min for the rest.
  const pace: StepPace = { translation: 60, refine: 10, tts: 20, alignment: 2, 'audio-mix': 3, render: 5 };
  const ids: PipelineStepId[] = ['probe-video', 'extract-audio', 'stt', 'translation', 'refine', 'tts', 'alignment', 'audio-mix', 'render'];
  const translatingAt = (percent: number) =>
    ids.map((id, i) => ({
      id,
      status: i < 3 ? ('completed' as const) : i === 3 ? ('running' as const) : ('pending' as const),
      progressPercent: i < 3 ? 100 : i === 3 ? percent : 0,
    }));
  const now = T0 + 120 * 60_000;

  it('the running step at its own pace, each step to come at the typical one (Tây Du Ký 1)', () => {
    // 45 % into its translation, 15 points in the last 15 min: 55 min left of it, then 40 min.
    // The whole run's pace made it "about 6 h 38 min" from an end an hour and a half away.
    const left = stepEtaSeconds({
      steps: translatingAt(45),
      stepSince: { id: 'translation', atMs: now - 15 * 60_000, percent: 30 },
      nowMs: now,
      pace,
      videoMinutes: minutes,
    });
    expect(left).toBe(55 * 60 + 40 * 60);
    // The same run by its overall percent (each step a ninth): 38 % after 33 % in 45 min.
    expect(runEtaSeconds({ atMs: now - 45 * 60_000, percent: 33 }, 38, now)).toBe(33_480);
  });

  it('the running step at the typical pace until it has moved 3 points', () => {
    const left = stepEtaSeconds({
      steps: translatingAt(45),
      stepSince: { id: 'translation', atMs: now - 60_000, percent: 44 },
      nowMs: now,
      pace,
      videoMinutes: minutes,
    });
    // 55 % of an hour's translation, then 40 min.
    expect(left).toBe(33 * 60 + 40 * 60);
    // First seen in another step: that step's pace says nothing of this one.
    expect(
      stepEtaSeconds({ steps: translatingAt(45), stepSince: { id: 'stt', atMs: now - 60 * 60_000, percent: 0 }, nowMs: now, pace, videoMinutes: minutes }),
    ).toBe(33 * 60 + 40 * 60);
  });

  it('none when a step to come was never learned, nothing is running, or the video has no length', () => {
    const { render: _render, ...noRender } = pace;
    expect(stepEtaSeconds({ steps: translatingAt(45), nowMs: now, pace: noRender, videoMinutes: minutes })).toBeUndefined();
    expect(stepEtaSeconds({ steps: translatingAt(45), nowMs: now, pace: { refine: 10 }, videoMinutes: minutes })).toBeUndefined();
    expect(stepEtaSeconds({ steps: ids.map((id) => ({ id, status: 'pending' as const, progressPercent: 0 })), nowMs: now, pace, videoMinutes: minutes })).toBeUndefined();
    expect(stepEtaSeconds({ steps: translatingAt(45), nowMs: now, pace, videoMinutes: 0 })).toBeUndefined();
  });

  it('a series analysis ends after speech-to-text: nothing after it counts', () => {
    const steps = ids.map((id, i) => ({ id, status: i < 2 ? ('completed' as const) : i === 2 ? ('running' as const) : ('pending' as const), progressPercent: i < 2 ? 100 : i === 2 ? 50 : 0 }));
    expect(stepEtaSeconds({ steps, endsAfter: 'stt', nowMs: now, pace: { stt: 30 }, videoMinutes: minutes })).toBe(15 * 60);
  });
});
