/**
 * The event loop held: when, for how long, and what the app was doing then.
 *
 * WHY: the health monitor (health.ts) reports the worst delay of each minute,
 * a minute late and with no context. On 2026-12-01 the backend stalled five
 * times (11.3 s, 2.9 s, 3.0 s, 1.5 s…) and none could be explained: whatever
 * held it was over by the time anyone looked. This watch looks at the clock
 * five times a second; a tick that comes a second or more late ends a stall,
 * and it is logged at once with the dubs and their steps, the long jobs, and
 * the requests that were in flight while it lasted.
 */
import { performance } from 'node:perf_hooks';

import type { StallRecord } from '@videodubber/shared';

/** How often the watch looks at the clock. */
export const STALL_WATCH_MS = 200;
/** A tick this late is a stall worth a line in the log. */
export const STALL_LOG_MS = 1000;
/** Stalls kept for diagnostics. */
const KEEP_STALLS = 20;
/** Finished requests remembered, to name those a stall overlapped. */
const KEEP_REQUESTS = 300;

/** A request and when it ran, on the performance clock (ms). */
interface RequestSpan {
  label: string;
  startMs: number;
  endMs?: number;
}

/**
 * The requests in flight and the recently finished ones, to say which ran
 * during a stall: a synchronous handler holds the loop while its request is
 * open. Pure but for the clock the caller passes.
 */
export class RequestSpans {
  private readonly open = new Map<string, RequestSpan>();
  private readonly done: RequestSpan[] = [];

  begin(id: string, label: string, atMs: number): void {
    this.open.set(id, { label, startMs: atMs });
    // A request whose client went away may never end: the oldest goes first.
    if (this.open.size > KEEP_REQUESTS) this.open.delete(this.open.keys().next().value!);
  }

  end(id: string, atMs: number): void {
    const span = this.open.get(id);
    if (!span) return;
    this.open.delete(id);
    this.done.push({ ...span, endMs: atMs });
    if (this.done.length > KEEP_REQUESTS) this.done.splice(0, this.done.length - KEEP_REQUESTS);
  }

  /** The requests that ran at some point between `fromMs` and `toMs`, the open ones marked. */
  during(fromMs: number, toMs: number): string[] {
    const out: string[] = [];
    for (const s of this.done) if (s.startMs <= toMs && (s.endMs ?? toMs) >= fromMs) out.push(s.label);
    for (const s of this.open.values()) if (s.startMs <= toMs) out.push(`${s.label} (open)`);
    return out;
  }
}

export interface StallWatchDeps {
  /** What the app was doing between two times on the performance clock, in a few words. */
  context: (fromMs: number, toMs: number) => string;
  log: (message: string) => void;
  /** The performance clock (tests). */
  now?: () => number;
  /** The wall clock (tests). */
  wallNow?: () => Date;
  intervalMs?: number;
  thresholdMs?: number;
}

export class StallWatch {
  private timer: ReturnType<typeof setInterval> | undefined;
  private last: number;
  private readonly kept: StallRecord[] = [];

  constructor(private readonly deps: StallWatchDeps) {
    this.last = this.now();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  start(): void {
    if (this.timer) return;
    this.last = this.now();
    this.timer = setInterval(() => this.check(), this.deps.intervalMs ?? STALL_WATCH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The timer's job (tests call it): the stall that just ended, if this tick came late enough. */
  check(): StallRecord | undefined {
    const now = this.now();
    const heldMs = Math.round(now - this.last - (this.deps.intervalMs ?? STALL_WATCH_MS));
    this.last = now;
    if (heldMs < (this.deps.thresholdMs ?? STALL_LOG_MS)) return undefined;
    let during: string;
    try {
      during = this.deps.context(now - heldMs, now);
    } catch (err) {
      during = `(could not tell: ${String(err)})`;
    }
    const record: StallRecord = { at: (this.deps.wallNow?.() ?? new Date()).toISOString(), heldMs, during };
    this.kept.push(record);
    if (this.kept.length > KEEP_STALLS) this.kept.splice(0, this.kept.length - KEEP_STALLS);
    this.deps.log(`[stall] the event loop was held for ${heldMs} ms, until ${record.at}, during: ${during}`);
    return record;
  }

  /** The last stalls, oldest first. */
  stalls(): StallRecord[] {
    return [...this.kept];
  }
}

/** The words of a stall's context: what ran, each list only when it has something. Pure. */
export function describeWork(work: {
  steps: readonly { projectId: string; step: string }[];
  jobs: readonly { kind: string; projectId?: string }[];
  requests: readonly string[];
}): string {
  const parts = [
    work.steps.length > 0 ? `dubs ${work.steps.map((s) => `${s.projectId} ${s.step}`).join(', ')}` : '',
    work.jobs.length > 0 ? `jobs ${work.jobs.map((j) => (j.projectId ? `${j.kind} (${j.projectId})` : j.kind)).join(', ')}` : '',
    work.requests.length > 0 ? `requests ${[...new Set(work.requests)].slice(0, 12).join(', ')}` : '',
  ].filter((p) => p.length > 0);
  return parts.length > 0 ? parts.join('; ') : 'nothing the app tracks (no dub step, job or request)';
}
