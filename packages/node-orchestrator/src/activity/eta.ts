import type { PipelineStepId, PipelineStepState } from '@videodubber/shared';

/**
 * Seconds left in a run, from its own pace since it was first seen running:
 * the time since then over the progress made since (`made` points of 100).
 * Rough, as steps do not take equal time, and absent until 3 points were made.
 * The fallback of {@link stepEtaSeconds}, for a run with nothing to learn from.
 *
 * WHY this pace and not the first step's start: a dub resumed after a pause
 * (or the app closing) keeps the start of its first run, days earlier for the
 * 48-part series, and that would make every estimate absurd. Pure.
 */
export function runEtaSeconds(since: { atMs: number; percent: number }, percent: number, nowMs = Date.now()): number | undefined {
  const made = percent - since.percent;
  const elapsed = (nowMs - since.atMs) / 1000;
  if (!(made >= 3) || percent >= 100 || !(elapsed > 0)) return undefined;
  return Math.round((elapsed * (100 - percent)) / made);
}

/** What each step takes per minute of video (seconds), by step. */
export type StepPace = Partial<Record<PipelineStepId, number>>;

/** A stretch that took up a paused step counts when it did at least this share of it. */
const MIN_STRETCH_SHARE = 0.5;

/** What a step's state says of its time. */
export type StepTimes = Pick<PipelineStepState, 'id' | 'status' | 'startedAt' | 'finishedAt' | 'waitedMs' | 'resumedAtPercent' | 'workedMs'>;

/**
 * What each step of a run took per minute of its video: what it worked
 * (`workedMs`, its waits for the graphics card left out), kept too when a
 * later run skipped the step as done (a re-render skips every step before the
 * mix). A step finished before `workedMs` was kept counts from its times if
 * it is still completed; skipped, its times are the skip's and say nothing.
 * A step taken up after a pause counts the share its last stretch did, if
 * that was half the step or more. Pure.
 */
export function stepPaceOf(steps: readonly StepTimes[], videoMinutes: number, options: { measuredOnly?: boolean } = {}): StepPace {
  const out: StepPace = {};
  if (!(videoMinutes > 0)) return out;
  for (const s of steps) {
    if (s.status !== 'completed' && s.status !== 'skipped') continue;
    const share = (100 - Math.max(0, Math.min(100, s.resumedAtPercent ?? 0))) / 100;
    if (share < MIN_STRETCH_SHARE) continue;
    const worked =
      s.workedMs ??
      (!options.measuredOnly && s.status === 'completed' && s.startedAt && s.finishedAt
        ? Date.parse(s.finishedAt) - Date.parse(s.startedAt) - Math.max(0, s.waitedMs ?? 0)
        : undefined);
    // A step that had nothing to do (a review pass with none set up) took no time: that is its pace.
    if (worked === undefined || !Number.isFinite(worked) || worked < 0) continue;
    out[s.id] = worked / 1000 / share / videoMinutes;
  }
  return out;
}

/**
 * What each step typically takes, from runs given most recent first: by
 * step, the median of the `recent` latest runs that did it (the machine, the
 * engines and the settings of a series change over its weeks). Pure.
 */
export function typicalPace(runs: readonly StepPace[], recent = 8): StepPace {
  const out: StepPace = {};
  const ids = new Set(runs.flatMap((r) => Object.keys(r) as PipelineStepId[]));
  for (const id of ids) {
    const values = runs
      .map((r) => r[id])
      .filter((v): v is number => v !== undefined)
      .slice(0, recent)
      .sort((a, b) => a - b);
    if (values.length === 0) continue;
    const mid = values.length >> 1;
    out[id] = values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
  }
  return out;
}

/**
 * What each step typically takes, learned from other runs given most recent
 * first: by step, from the runs that measured it (`workedMs`) when any did;
 * else from the times of their completed steps, which hold their waits for
 * the card (steps finished before `workedMs` was kept). With two dubs taking
 * turns on the card, those can be twice the work. Pure.
 */
export function learnedPace(runs: readonly { steps: readonly StepTimes[]; videoMinutes: number }[]): StepPace {
  const measured = typicalPace(runs.map((r) => stepPaceOf(r.steps, r.videoMinutes, { measuredOnly: true })));
  const timed = typicalPace(runs.map((r) => stepPaceOf(r.steps, r.videoMinutes)));
  return { ...timed, ...measured };
}

/**
 * Seconds left step by step: the running step at its own pace once it has
 * moved 3 points (at the typical pace before that), and each step after it at
 * the typical pace for this video's length. The run's overall percent counts
 * each of the nine steps as a ninth, so its pace drawn over the whole run made
 * Tây Du Ký part 1, 45 % into a translation at 18 lines a minute, "about 6 h
 * 38 min" from an end an hour and a half away (claude-dubber, 2026-12-01,
 * finding #19): five steps to come, each taken to last as long as that
 * translation. Undefined when a step to come has no typical pace. Pure.
 */
export function stepEtaSeconds(args: {
  steps: readonly Pick<PipelineStepState, 'id' | 'status' | 'progressPercent'>[];
  endsAfter?: PipelineStepId;
  /** Where the running step stood when first seen working, and when (its waits for the card left out). */
  stepSince?: { id: PipelineStepId; atMs: number; percent: number };
  nowMs: number;
  pace: StepPace;
  videoMinutes: number;
}): number | undefined {
  const last = args.endsAfter ? args.steps.findIndex((s) => s.id === args.endsAfter) : -1;
  const steps = last >= 0 ? args.steps.slice(0, last + 1) : args.steps;
  const at = steps.findIndex((s) => s.status === 'running');
  if (at < 0 || !(args.videoMinutes > 0)) return undefined;
  const running = steps[at]!;
  const percent = Math.max(0, Math.min(100, running.progressPercent));
  const since = args.stepSince?.id === running.id ? args.stepSince : undefined;
  const made = since ? percent - since.percent : 0;
  const elapsed = since ? (args.nowMs - since.atMs) / 1000 : 0;
  const typical = args.pace[running.id];
  let left: number;
  if (since && made >= 3 && elapsed > 0) left = (elapsed * (100 - percent)) / made;
  else if (typical !== undefined) left = (typical * args.videoMinutes * (100 - percent)) / 100;
  else return undefined;
  for (const s of steps.slice(at + 1)) {
    if (s.status === 'completed' || s.status === 'skipped') continue;
    const p = args.pace[s.id];
    if (p === undefined) return undefined;
    left += p * args.videoMinutes;
  }
  return Math.round(left);
}
