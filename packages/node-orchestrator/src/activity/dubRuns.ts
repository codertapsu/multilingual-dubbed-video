/**
 * Dubs and renders as activity: one entry per run, from the moment it is asked
 * for (waiting in the queue, or started at once) through its steps to how it
 * ended (finished, failed, paused, waiting for the review).
 *
 * The orchestrator says when a run is scheduled, leaves the queue unstarted,
 * or ends (orchestrator.ts calls {@link DubRunTracker.scheduled},
 * {@link DubRunTracker.dequeued}, {@link DubRunTracker.ended}): scheduling
 * happens in the asker's own request, so the entry records who asked (the
 * window, an agent, the series starting its parts) even when the run only
 * starts hours later, when a slot frees. The steps and the ending come from
 * the run's own events (every project's bus, activityRoutes.ts).
 *
 * WHY: a dub was followed only by its Processing screen, and nothing recorded
 * who had started it: the 48 parts of the production were queued by an agent
 * (claude-dubber report, 2026-11-23, R3).
 */
import { pipelineStepLabel, type ActivityInitiator, type PipelineState, type PipelineStepId, type Project, type QueueReason } from '@videodubber/shared';

import type { PipelineEvent } from '../events.js';
import { runEtaSeconds, stepEtaSeconds, type StepPace } from './eta.js';
import { activity, said, type ActivityHandle, type ActivityRegistry, type ActivityText } from './registry.js';

export const DUB_RUN_KINDS: readonly string[] = ['dub.run', 'dub.render'];

/**
 * Progress that comes this fast is restored, not made: a run resumed after a
 * pause first reads its step's saved progress back, then the parts it had
 * finished, all within seconds. Counted as pace, Xuyên Không Tây Du Ký's
 * speaker detection read "about 14 min left" with 38 parts of ~4.5 min each
 * to go (claude-dubber, 2026-12-01, finding #10). A jump of at least
 * RESTORED_MIN_POINTS of the run, at RESTORED_POINTS_PER_SEC or faster, moves
 * the pace's start past it. Real work on anything but a clip of a minute or
 * two never moves a whole run a point a second.
 */
const RESTORED_MIN_POINTS = 2;
const RESTORED_POINTS_PER_SEC = 1;

/**
 * A step's own progress this fast is restored or reused, not made: a paused
 * translation reads its saved batches back at once (0 to 45 % in a second),
 * a re-dub takes its unchanged voices from the cache a request at a time.
 * The step's own pace starts after it. A step that moves a point a second
 * takes under two minutes: its typical time serves.
 */
const STEP_RESTORED_POINTS_PER_SEC = 1;

/**
 * A step waiting for the graphics card says so in its detail (runner
 * gpuWaitDetail). That time is not the run's work: counted as pace, Quy Khư
 * part 1, which waited an hour for the card and then translated 16-18 lines a
 * minute, read "about 3 h 02 min left" 48 min before it was done. And while
 * it waits, its time left is the other dub's, so it gives none
 * (claude-dubber, 2026-12-01, finding #13).
 */
function waitingForCard(p: { currentStep?: string; steps: readonly { id: string; detail?: { key: string } }[] }): boolean {
  const step = p.currentStep ? p.steps.find((s) => s.id === p.currentStep) : undefined;
  return step?.detail?.key.startsWith('step-detail.gpu-wait') === true;
}

interface Run {
  handle: ActivityHandle;
  percent: number | null;
  step?: string;
  /** A running state was seen in this run: its later review stop or pause is its ending. */
  sawRunning: boolean;
  /** When this run was first seen running, and how far it was then: its pace, for the time left. */
  since?: { atMs: number; percent: number };
  /** When `percent` last changed (ms). */
  percentAtMs?: number;
  /** Since when the run waits for the graphics card (ms), while it does. */
  waitingSince?: number;
  /** Time spent waiting for the card since `since` (ms): not work, so not pace. */
  waitedMs?: number;
  /** The time left last estimated (s), for the queue view. */
  eta?: number;
  /** The running step when first seen working, and its progress then: its own pace. */
  stepSince?: { id: PipelineStepId; atMs: number; percent: number };
  /** Time spent waiting for the card since `stepSince` (ms). */
  stepWaitedMs?: number;
  /** The running step's progress as last seen, and when it last changed (ms). */
  stepPercent?: number;
  stepPercentAtMs?: number;
  /** The steps as the last state said. */
  steps?: PipelineState['steps'];
  endsAfter?: PipelineStepId;
  /** What each step takes here, per minute of this run's video (setTypicalPace). */
  typical?: { pace: StepPace; videoMinutes: number };
  /** Queued again after a restart, its asker not known yet (see {@link DubRunTracker.adoptRestored}). */
  needsInitiator?: boolean;
  /** The queue's reason it waits, as last said ({@link DubRunTracker.waiting}). */
  waitReason?: string;
}

/**
 * Why a queued dub waits, as its activity says it: the queue's own reason
 * (scheduler/admit.ts), in the words of the queue view.
 */
export function queueWaitText(reason: QueueReason, heldBy?: string): ActivityText {
  switch (reason) {
    case 'pressure':
      return said('Waiting: the computer is short of memory', 'activity.text.wait-memory');
    case 'gpu-turns':
      return said('Waiting: two dubs already take turns on the graphics card', 'activity.text.wait-gpu-turns');
    case 'gpu-hold': {
      const app = heldBy ?? 'another app';
      return said(`Waiting: ${app} is using the graphics card`, 'activity.text.wait-gpu-hold', { app });
    }
    case 'heavy-busy':
      return said('Waiting for the computer to be free', 'activity.text.wait-heavy');
    case 'paused':
      return said('Waiting: the queue is paused', 'activity.text.wait-paused');
    case 'no-slot':
      return said('Waiting its turn', 'activity.text.wait-turn');
  }
}

/** A run starting from the mix or the render is a render (Export's "Render again", the studio's Render). */
export const isRenderStep = (step: PipelineStepId | undefined): boolean => step === 'audio-mix' || step === 'render';

export class DubRunTracker {
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly registry: ActivityRegistry = activity,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A run was scheduled: started now, or waiting in the queue. Called in the
   * asker's context. `restored`: the queue read back at start-up, whose asker
   * is found in the activity read back from disk.
   */
  scheduled(
    project: Pick<Project, 'id' | 'name'> & { series?: Project['series'] },
    how: { queued: boolean; fromStep?: PipelineStepId; restored?: boolean },
  ): void {
    this.close(project.id, 'Replaced by a new run');
    const render = isRenderStep(how.fromStep);
    const parent = project.series?.role === 'parent';
    const name = { name: project.name };
    const title = render
      ? said(`Rendering “${project.name}”`, 'activity.text.dub-render', name)
      : parent
        ? said(`Transcribing “${project.name}” for its parts`, 'activity.text.dub-parent', name)
        : said(`Dubbing “${project.name}”`, 'activity.text.dub-run', name);
    const initiator = how.restored ? this.lastInitiatorOf(project.id) : undefined;
    const handle = this.registry.start({
      kind: render ? 'dub.render' : 'dub.run',
      title,
      projectId: project.id,
      waiting: how.queued,
      message: how.queued ? said('Waiting in the queue', 'activity.text.queue-waiting') : said('Starting', 'activity.text.starting'),
      ...(how.restored ? { initiator: initiator ?? { kind: 'scheduler' } } : {}),
    });
    this.runs.set(project.id, { handle, percent: null, sawRunning: false, ...(how.restored && !initiator ? { needsInitiator: true } : {}) });
  }

  /**
   * Why a queued run still waits, at each look of the queue: the entry said
   * only "Waiting in the queue", and a render that waited 24 minutes for
   * memory could not say why afterwards (claude-dubber, 2026-12-01). Written
   * when the reason changes, not at every look.
   */
  waiting(projectId: string, held: { reason: QueueReason; heldBy?: string }): void {
    const run = this.runs.get(projectId);
    if (!run || run.sawRunning) return;
    const key = `${held.reason}:${held.heldBy ?? ''}`;
    if (run.waitReason === key) return;
    run.waitReason = key;
    this.registry.patch(run.handle.id, { state: 'waiting', message: queueWaitText(held.reason, held.heldBy) });
  }

  /** Taken out of the queue before it started (paused while waiting). */
  dequeued(projectId: string): void {
    this.close(projectId, said('Taken out of the queue', 'activity.text.dequeued'));
  }

  /** The run's work is over, however it ended: an entry its events did not end stops here. */
  ended(projectId: string): void {
    this.close(projectId, said('Stopped', 'activity.text.stopped'));
  }

  /** One event of a project's run (EventBusRegistry.observe). */
  onEvent(projectId: string, event: PipelineEvent): void {
    const run = this.runs.get(projectId);
    if (!run) return;
    if (event.type === 'done') {
      run.handle.done(said('Finished', 'activity.text.finished'));
      this.runs.delete(projectId);
      return;
    }
    if (event.type === 'error') {
      run.handle.fail(event.error);
      this.runs.delete(projectId);
      return;
    }
    if (event.type !== 'state') return;
    const p = event.pipeline;
    // A continued run first re-reads where the last one stopped (paused, or at
    // the review): only once this run has been seen running are those its end.
    if (run.sawRunning && p.awaitingReview) {
      run.handle.done(said('Waiting for your review: the draft translation is ready', 'activity.text.review-ready'));
      this.runs.delete(projectId);
      return;
    }
    if (run.sawRunning && p.status === 'paused') {
      run.handle.cancelled(
        p.pausedStep
          ? said(`Paused at “${pipelineStepLabel(p.pausedStep)}”: it continues where it stopped`, 'activity.text.paused-at', { stepKey: `opt.step.${p.pausedStep}` })
          : said('Paused: it continues where it stopped', 'activity.text.paused'),
      );
      this.runs.delete(projectId);
      return;
    }
    if (p.status !== 'running' || p.awaitingReview) return;
    run.sawRunning = true;
    const step = p.currentStep ? pipelineStepLabel(p.currentStep) : undefined;
    const percent = Number.isFinite(p.progressPercent) ? Math.round(p.progressPercent) : null;
    const now = this.now();
    // The running step's own progress, for the time left step by step (eta.ts stepEtaSeconds).
    const runningStep = p.steps.find((s) => s.status === 'running' && s.id === p.currentStep);
    const stepStart = (): void => {
      run.stepSince = runningStep ? { id: runningStep.id, atMs: now, percent: runningStep.progressPercent } : undefined;
      // A wait already under way counts for this step only from now.
      run.stepWaitedMs = run.waitingSince !== undefined ? -(now - run.waitingSince) : 0;
      run.stepPercent = runningStep?.progressPercent;
      run.stepPercentAtMs = now;
    };
    const restart = (): void => {
      run.since = { atMs: now, percent: percent! };
      run.waitedMs = 0;
      if (run.waitingSince !== undefined) run.waitingSince = now;
      stepStart();
    };
    if (!run.since && percent !== null) restart();
    else if (run.since && percent !== null && run.percent !== null && run.percentAtMs !== undefined) {
      const jump = percent - run.percent;
      const seconds = Math.max(0.001, (now - run.percentAtMs) / 1000);
      if (jump >= RESTORED_MIN_POINTS && jump / seconds >= RESTORED_POINTS_PER_SEC) restart();
    }
    if (runningStep && run.stepSince?.id !== runningStep.id) stepStart();
    else if (runningStep && run.stepPercent !== undefined && run.stepPercentAtMs !== undefined && runningStep.progressPercent > run.stepPercent) {
      const seconds = Math.max(0.001, (now - run.stepPercentAtMs) / 1000);
      if ((runningStep.progressPercent - run.stepPercent) / seconds >= STEP_RESTORED_POINTS_PER_SEC) stepStart();
    }
    if (runningStep && runningStep.progressPercent !== run.stepPercent) {
      run.stepPercent = runningStep.progressPercent;
      run.stepPercentAtMs = now;
    }
    run.steps = p.steps;
    run.endsAfter = p.endsAfter;
    const waiting = waitingForCard(p);
    if (waiting && run.waitingSince === undefined) run.waitingSince = now;
    else if (!waiting && run.waitingSince !== undefined) {
      run.waitedMs = (run.waitedMs ?? 0) + (now - run.waitingSince);
      run.stepWaitedMs = (run.stepWaitedMs ?? 0) + (now - run.waitingSince);
      run.waitingSince = undefined;
    }
    const eta = this.timeLeft(run, percent, now);
    // The bus repeats a state at every write; the list needs only what moved:
    // the percent, the step, or a time left that drifted (a minute, and a tenth).
    const drifted = eta !== undefined && run.eta !== undefined ? Math.abs(eta - run.eta) >= Math.max(60, run.eta * 0.1) : eta !== run.eta;
    if (percent === run.percent && step === run.step && !drifted && this.registry.get(run.handle.id)?.state === 'running') return;
    if (percent !== run.percent) run.percentAtMs = now;
    run.percent = percent;
    run.step = step;
    run.eta = eta;
    run.handle.progress(percent, p.currentStep && step ? said(step, `opt.step.${p.currentStep}`) : undefined, run.eta);
  }

  /**
   * A running dub's time left from its own pace (seconds), if it can tell
   * yet: worked out when asked, so it counts the time since the last progress
   * too. The one saved at the last change of percent read "about 8 min left"
   * for an hour in which nothing moved (claude-dubber, 2026-11-27).
   */
  etaOf(projectId: string): number | undefined {
    const run = this.runs.get(projectId);
    return run ? this.timeLeft(run, run.percent, this.now()) : undefined;
  }

  /**
   * The time left from the run's own working pace: its waits for the card
   * left out, none while it waits. Step by step where the series' finished
   * parts say what each step takes here ({@link setTypicalPace}); from the
   * whole run's pace otherwise.
   */
  private timeLeft(run: Run, percent: number | null, now: number): number | undefined {
    if (percent === null || !run.since || run.waitingSince !== undefined) return undefined;
    if (run.typical && run.steps) {
      const bySteps = stepEtaSeconds({
        steps: run.steps,
        ...(run.endsAfter ? { endsAfter: run.endsAfter } : {}),
        ...(run.stepSince ? { stepSince: { ...run.stepSince, atMs: run.stepSince.atMs + (run.stepWaitedMs ?? 0) } } : {}),
        nowMs: now,
        pace: run.typical.pace,
        videoMinutes: run.typical.videoMinutes,
      });
      if (bySteps !== undefined) return bySteps;
    }
    return runEtaSeconds(run.since, percent, now - (run.waitedMs ?? 0));
  }

  /**
   * What each step takes on this computer for a run's video, learned from its
   * series' finished parts (Orchestrator.learnStepPace): its time left is then
   * worked out step by step (finding #19). Ignored for a run not being followed.
   */
  setTypicalPace(projectId: string, pace: StepPace, videoMinutes: number): void {
    const run = this.runs.get(projectId);
    if (run) run.typical = { pace, videoMinutes };
  }

  /**
   * After the activity was read back from disk: the queued runs re-entered
   * before it was get the asker of their project's last run.
   */
  adoptRestored(): void {
    for (const [projectId, run] of this.runs) {
      if (!run.needsInitiator) continue;
      const initiator = this.lastInitiatorOf(projectId, run.handle.id);
      if (initiator) this.registry.patch(run.handle.id, { initiator });
      run.needsInitiator = false;
    }
  }

  /** Who asked for the project's last run before this one, as the activity remembers it. */
  private lastInitiatorOf(projectId: string, except?: string): ActivityInitiator | undefined {
    const last = this.registry
      .list({ projectId })
      .find((e) => e.id !== except && DUB_RUN_KINDS.includes(e.kind) && e.initiator.kind !== 'unknown');
    return last?.initiator;
  }

  private close(projectId: string, message: ActivityText): void {
    const run = this.runs.get(projectId);
    if (!run) return;
    run.handle.cancelled(message);
    this.runs.delete(projectId);
  }
}

/** The app's one tracker (orchestrator.ts reports to it; the routes feed it the events). */
export const dubRuns = new DubRunTracker();
