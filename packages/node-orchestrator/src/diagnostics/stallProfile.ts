/**
 * What held the event loop during a stall, from a V8 sampling profile.
 *
 * WHY: stallWatch.ts says when a stall happened and what ran around it, but
 * on 2026-12-01 five stalls of 1.7-4.3 s (during translations, in the first
 * minute of a mix) had nothing synchronous to show for them in the code read.
 * Only the code itself can say. Once a stall has been seen, the backend keeps
 * a light sampling profile (100 samples a second, restarted every 5 minutes),
 * and the next stall names the functions that held it.
 *
 * The analysis is pure; {@link StallProfiler} drives V8's profiler through
 * the in-process inspector (no debugger, no --inspect flag), and does nothing
 * where the runtime has no inspector.
 */
import { Session } from 'node:inspector';

/** The parts of a V8 CPU profile (Profiler.stop) the analysis reads. */
export interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }[];
  /** Microseconds, on the profiler's clock. */
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

/** Sampling every 10 ms: about 170 samples in a 1.7 s stall, at a cost a running dub does not feel. */
export const SAMPLING_INTERVAL_US = 10_000;
/** A profile is restarted this often, so the samples kept stay small. */
export const PROFILE_WINDOW_MS = 5 * 60_000;
/** Frames shown per stack, and stacks per stall. */
const FRAMES = 6;
const STACKS = 3;

/** One frame in words: `name (file:line)`, the file's last part only. */
function frameText(f: CpuProfile['nodes'][number]['callFrame']): string {
  const file = f.url ? f.url.split(/[\\/]/).pop() : '';
  const name = f.functionName || '(anonymous)';
  return file ? `${name} (${file}:${f.lineNumber + 1})` : name;
}

/**
 * The stacks that held the last `windowMs` of a profile, most samples first,
 * each as "share% leaf < caller < caller…". V8's own nodes ("(garbage
 * collector)", "(program)") are named as they are; "(idle)" is the loop
 * waiting, so it never counts. Empty when the window has no samples. Pure.
 * The window ends `lateMs` before the profile does: where the stall ended,
 * when the profile was stopped after it.
 */
export function stallStacks(profile: CpuProfile, windowMs: number, lateMs = 0): string[] {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  if (samples.length === 0) return [];
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  // Each sample's time, from the start, then those within the window before the end.
  const times: number[] = [];
  let t = profile.startTime;
  for (let i = 0; i < samples.length; i++) {
    t += deltas[i] ?? 0;
    times.push(t);
  }
  const to = profile.endTime - lateMs * 1000;
  const from = to - windowMs * 1000;
  const counts = new Map<number, number>();
  let total = 0;
  for (let i = 0; i < samples.length; i++) {
    // A sample stands for the interval before its time: one at the window's start is outside it.
    if (times[i]! <= from || times[i]! > to) continue;
    const node = byId.get(samples[i]!);
    if (!node || node.callFrame.functionName === '(idle)') continue;
    counts.set(node.id, (counts.get(node.id) ?? 0) + 1);
    total += 1;
  }
  if (total === 0) return [];
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, STACKS)
    .map(([id, n]) => {
      const frames: string[] = [];
      for (let at: number | undefined = id; at !== undefined && frames.length < FRAMES; at = parent.get(at)) {
        const node = byId.get(at);
        if (!node || node.callFrame.functionName === '(root)') break;
        frames.push(frameText(node.callFrame));
      }
      return `${Math.round((n / total) * 100)}% ${frames.join(' < ')}`;
    });
}

/** How busy the backend was during a stall, in words. Pure. */
export function cpuWords(cpuMs: number, heldMs: number): string {
  const share = heldMs > 0 ? cpuMs / heldMs : 0;
  // The process's time counts every thread (libuv's pool, V8's GC helpers):
  // over the stall's own length, the loop was computing; well under, it waited.
  if (share >= 0.7) return `the backend computed for ${Math.round(cpuMs)} ms of it (work in JavaScript or a synchronous call)`;
  return `the backend computed for only ${Math.round(cpuMs)} ms of it (waiting: a synchronous file call, or its memory paged out)`;
}

/** Drives V8's sampling profiler for {@link stallStacks}. */
export class StallProfiler {
  private session: Session | undefined;
  private running = false;
  private rotateTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: { log: (message: string) => void; enabled?: boolean } = { log: () => undefined }) {}

  private post<T>(method: string, params: object = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      this.session!.post(method, params, (err, result) => (err ? reject(err) : resolve(result as T)));
    });
  }

  /** Start keeping a profile (after a first stall). Never throws. */
  async arm(): Promise<void> {
    if (this.running || this.opts.enabled === false || !process.features.inspector) return;
    try {
      this.session ??= new Session();
      this.session.connect();
      await this.post('Profiler.enable');
      await this.post('Profiler.setSamplingInterval', { interval: SAMPLING_INTERVAL_US });
      await this.post('Profiler.start');
      this.running = true;
      // A fresh profile every few minutes: what a stall needs is its own seconds.
      this.rotateTimer = setInterval(() => void this.restart(), PROFILE_WINDOW_MS);
      this.rotateTimer.unref?.();
      this.opts.log('[stall] keeping a light profile from now on, so the next stall names the code that held the backend');
    } catch (err) {
      this.opts.log(`[stall] could not keep a profile (${String(err)})`);
      this.stop();
    }
  }

  private async restart(): Promise<CpuProfile | undefined> {
    if (!this.running) return undefined;
    try {
      const { profile } = await this.post<{ profile: CpuProfile }>('Profiler.stop');
      await this.post('Profiler.start');
      return profile;
    } catch {
      this.stop();
      return undefined;
    }
  }

  /**
   * The stacks of the stall that just ended (`heldMs`, at `endedAt` on the
   * performance clock), when a profile is kept; undefined otherwise. The window
   * ends where the stall did: cut at this stop, a report slowed by paging
   * (2026-12-02 22:31) put it on the watch's own work and missed the stall.
   */
  async capture(heldMs: number, endedAt?: number): Promise<string[] | undefined> {
    // Measured just before the stop, which V8 stamps synchronously in post().
    const lateMs = endedAt === undefined ? 0 : Math.max(0, performance.now() - endedAt);
    const profile = await this.restart();
    return profile ? stallStacks(profile, heldMs + 100, lateMs) : undefined;
  }

  stop(): void {
    if (this.rotateTimer) clearInterval(this.rotateTimer);
    this.rotateTimer = undefined;
    this.running = false;
    try {
      this.session?.disconnect();
    } catch {
      /* already gone */
    }
    this.session = undefined;
  }
}
