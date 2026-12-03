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
import { PerformanceObserver, performance } from 'node:perf_hooks';

import type { StallRecord } from '@videodubber/shared';

import { cpuWords } from './stallProfile.js';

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
  /** The process's processor time so far (process.cpuUsage; tests). */
  cpu?: () => { user: number; system: number };
  /** Milliseconds of garbage collection between two times on the performance clock ({@link gcTracker}). */
  gcMs?: (fromMs: number, toMs: number) => number;
  /**
   * A stall just ended (after it is logged): the profiler takes its stacks.
   * `endedAt` is when it ended on the performance clock, so the profile is cut
   * there and not at the capture, which comes after the report's own work.
   */
  onStall?: (record: StallRecord, endedAt: number) => void;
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
  private lastCpu: { user: number; system: number };
  private readonly kept: StallRecord[] = [];

  constructor(private readonly deps: StallWatchDeps) {
    this.last = this.now();
    this.lastCpu = this.cpu();
  }

  private cpu(): { user: number; system: number } {
    return this.deps.cpu ? this.deps.cpu() : process.cpuUsage();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  start(): void {
    if (this.timer) return;
    this.last = this.now();
    this.lastCpu = this.cpu();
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
    // The stall ends here, before the report's own work: "until" says so.
    const wall = this.deps.wallNow?.() ?? new Date();
    const cpu = this.cpu();
    const heldMs = Math.round(now - this.last - (this.deps.intervalMs ?? STALL_WATCH_MS));
    const cpuMs = Math.round((cpu.user - this.lastCpu.user + cpu.system - this.lastCpu.system) / 1000);
    this.last = now;
    this.lastCpu = cpu;
    if (heldMs < (this.deps.thresholdMs ?? STALL_LOG_MS)) return undefined;
    let during: string;
    try {
      during = this.deps.context(now - heldMs, now);
    } catch (err) {
      during = `(could not tell: ${String(err)})`;
    }
    const gcMs = this.deps.gcMs ? Math.round(this.deps.gcMs(now - heldMs, now)) : undefined;
    const record: StallRecord = {
      at: wall.toISOString(),
      heldMs,
      cpuMs,
      ...(gcMs !== undefined ? { gcMs } : {}),
      during,
    };
    this.kept.push(record);
    if (this.kept.length > KEEP_STALLS) this.kept.splice(0, this.kept.length - KEEP_STALLS);
    // Busy or waiting decides where to look: code that computes, or a
    // synchronous call and memory paged out (2026-12-01: five stalls).
    this.deps.log(
      `[stall] the event loop was held for ${heldMs} ms, until ${record.at}; ${cpuWords(cpuMs, heldMs)}` +
        `${gcMs !== undefined ? `, ${gcMs} ms of it collecting garbage` : ''}; during: ${during}`,
    );
    this.deps.onStall?.(record, now);
    // The report (what ran, the log line, the profile's stop) is the watch's own
    // work: the next tick measures from its end. 2026-12-02 22:31, while a 27B
    // model loaded, the report of a 2.1 s stall itself took about 3.7 s, and the
    // next tick logged that as a stall of its own, its profile only the report.
    const after = this.now();
    const afterCpu = this.cpu();
    const reportMs = Math.round(after - now);
    const reportCpuMs = Math.round((afterCpu.user - cpu.user + afterCpu.system - cpu.system) / 1000);
    this.last = after;
    this.lastCpu = afterCpu;
    if (reportMs >= (this.deps.thresholdMs ?? STALL_LOG_MS)) {
      this.deps.log(`[stall] reporting it held the event loop ${reportMs} ms more; ${cpuWords(reportCpuMs, reportMs)}`);
    }
    return record;
  }

  /** The stacks the profiler found for a stall, kept with it for diagnostics. */
  annotate(record: StallRecord, stacks: readonly string[]): void {
    const kept = this.kept.find((r) => r === record || r.at === record.at);
    if (kept) kept.stacks = [...stacks];
  }

  /** The last stalls, oldest first. */
  stalls(): StallRecord[] {
    return [...this.kept];
  }
}

/**
 * Garbage collection as it happens (a PerformanceObserver of 'gc' entries),
 * for the time it took within a stall. Keeps the last few hundred.
 */
export function gcTracker(): { msBetween: (fromMs: number, toMs: number) => number; disconnect: () => void } {
  const entries: { start: number; end: number }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) entries.push({ start: e.startTime, end: e.startTime + e.duration });
    if (entries.length > 500) entries.splice(0, entries.length - 500);
  });
  observer.observe({ entryTypes: ['gc'] });
  return {
    msBetween: (fromMs, toMs) =>
      entries.reduce((t, e) => t + Math.max(0, Math.min(e.end, toMs) - Math.max(e.start, fromMs)), 0),
    disconnect: () => observer.disconnect(),
  };
}

/** The words of a stall's context: what ran, each list only when it has something. Pure. */
export function describeWork(work: {
  steps: readonly { projectId: string; step: string }[];
  /** Jobs at work: one waiting in the queue holds nothing (2026-12-01: 16 queued dubs made the line unreadable). */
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
