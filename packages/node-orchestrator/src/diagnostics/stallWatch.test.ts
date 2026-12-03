import { describe, expect, it } from 'vitest';

import { describeWork, RequestSpans, STALL_WATCH_MS, StallWatch } from './stallWatch.js';

describe('the stall watch (five stalls of 2026-12-01 stayed unexplained)', () => {
  function watch(contextOf: (from: number, to: number) => string = () => 'dubs proj_a audio-mix') {
    let clock = 1000;
    // The process's processor time (µs): a test says how much a stall used.
    let cpuUs = 0;
    const logs: string[] = [];
    const asked: [number, number][] = [];
    const stalls: unknown[] = [];
    const w = new StallWatch({
      now: () => clock,
      wallNow: () => new Date('2026-12-01T21:18:03.000Z'),
      cpu: () => ({ user: cpuUs, system: 0 }),
      context: (from, to) => {
        asked.push([from, to]);
        return contextOf(from, to);
      },
      log: (m) => logs.push(m),
      onStall: (r) => stalls.push(r),
    });
    return { w, logs, asked, stalls, advance: (ms: number, cpuMs = 0) => ((clock += ms), (cpuUs += cpuMs * 1000)) };
  }

  it('measures the next tick from the end of its report: a slow report is said once, never as another stall (2026-12-02 22:31)', () => {
    let clock = 1000;
    const base = Date.UTC(2026, 11, 2, 22, 31, 0);
    const logs: string[] = [];
    const ended: number[] = [];
    const w = new StallWatch({
      now: () => clock,
      wallNow: () => new Date(base + clock),
      cpu: () => ({ user: 0, system: 0 }),
      // The report's own work is slow: what ran, read while memory was paged out.
      context: () => ((clock += 3500), 'dubs proj_a audio-mix'),
      log: (m) => logs.push(m),
      onStall: (_record, endedAt) => ended.push(endedAt),
    });
    clock += STALL_WATCH_MS;
    w.check();
    clock += STALL_WATCH_MS + 2100;
    const stallEnd = clock;
    // "until" is the stall's end, before the report; the profile is cut there too.
    expect(w.check()).toMatchObject({ heldMs: 2100, at: new Date(base + stallEnd).toISOString() });
    expect(ended).toEqual([stallEnd]);
    expect(logs[1]).toBe(
      '[stall] reporting it held the event loop 3500 ms more; the backend computed for only 0 ms of it (waiting: a synchronous file call, or its memory paged out)',
    );
    clock += STALL_WATCH_MS;
    expect(w.check()).toBeUndefined();
    expect(logs).toHaveLength(2);
  });

  it('says nothing while the ticks come on time, or a little late', () => {
    const { w, logs, advance } = watch();
    for (let i = 0; i < 10; i++) {
      advance(STALL_WATCH_MS + 150);
      expect(w.check()).toBeUndefined();
    }
    expect(logs).toEqual([]);
    expect(w.stalls()).toEqual([]);
  });

  it('logs a stall as it ends, with how long, how busy the backend was and what ran meanwhile', () => {
    const { w, logs, asked, stalls, advance } = watch();
    advance(STALL_WATCH_MS);
    w.check();
    advance(STALL_WATCH_MS + 2850, 2900);
    const record = w.check();
    expect(record).toEqual({ at: '2026-12-01T21:18:03.000Z', heldMs: 2850, cpuMs: 2900, during: 'dubs proj_a audio-mix' });
    expect(logs).toEqual([
      '[stall] the event loop was held for 2850 ms, until 2026-12-01T21:18:03.000Z; the backend computed for 2900 ms of it (work in JavaScript or a synchronous call); during: dubs proj_a audio-mix',
    ]);
    expect(stalls).toEqual([record]);
    // Asked about the stall's own window.
    expect(asked).toEqual([[1200 + STALL_WATCH_MS, 1200 + STALL_WATCH_MS + 2850]]);
    expect(w.stalls()).toEqual([record]);
  });

  it('still logs when the context cannot be told', () => {
    const { w, logs, advance } = watch(() => {
      throw new Error('no store');
    });
    advance(STALL_WATCH_MS + 5000);
    expect(w.check()?.during).toContain('could not tell');
    expect(logs).toHaveLength(1);
  });

  it('keeps the last 20 stalls', () => {
    const { w, advance } = watch();
    for (let i = 0; i < 25; i++) {
      advance(STALL_WATCH_MS + 1000 + i);
      w.check();
    }
    expect(w.stalls()).toHaveLength(20);
    expect(w.stalls()[0]!.heldMs).toBe(1005);
  });
});

describe('busy or waiting: where to look for what held a stall', () => {
  it('says the backend waited when it used little processor time meanwhile', () => {
    let clock = 0;
    let cpuUs = 0;
    const logs: string[] = [];
    const w = new StallWatch({ now: () => clock, cpu: () => ({ user: cpuUs, system: 0 }), context: () => 'x', log: (m) => logs.push(m), gcMs: () => 12 });
    clock += STALL_WATCH_MS + 3000;
    cpuUs += 40_000;
    expect(w.check()).toMatchObject({ heldMs: 3000, cpuMs: 40, gcMs: 12 });
    expect(logs[0]).toContain('the backend computed for only 40 ms of it (waiting: a synchronous file call, or its memory paged out), 12 ms of it collecting garbage');
  });

  it('keeps the stacks the profiler found with the stall', () => {
    let clock = 0;
    const w = new StallWatch({ now: () => clock, cpu: () => ({ user: 0, system: 0 }), context: () => 'x', log: () => undefined });
    clock += STALL_WATCH_MS + 1500;
    const record = w.check()!;
    w.annotate(record, ['80% readFileSync < loadThing (server.js:12)']);
    expect(w.stalls()[0]!.stacks).toEqual(['80% readFileSync < loadThing (server.js:12)']);
  });
});

describe('the requests a stall overlapped', () => {
  it('names the requests that ran during it, the open ones marked', () => {
    const spans = new RequestSpans();
    spans.begin('1', 'GET /projects', 0);
    spans.end('1', 50);
    spans.begin('2', 'POST /projects/p1/render', 900);
    spans.end('2', 3900);
    spans.begin('3', 'PUT /projects/p2/settings', 3000);
    spans.begin('4', 'GET /queue', 5000);
    expect(spans.during(1000, 3500)).toEqual(['POST /projects/p1/render', 'PUT /projects/p2/settings (open)']);
    // A request never answered is let go once there are many.
    for (let i = 0; i < 400; i++) spans.begin(`x${i}`, 'GET /x', 6000 + i);
    expect(spans.during(0, 10).length).toBeLessThan(5);
  });

  it('puts what ran into a few words', () => {
    expect(
      describeWork({
        steps: [{ projectId: 'proj_a', step: 'audio-mix' }],
        jobs: [{ kind: 'speakers.detect', projectId: 'proj_b' }, { kind: 'external' }],
        requests: ['GET /projects', 'GET /projects'],
      }),
    ).toBe('dubs proj_a audio-mix; jobs speakers.detect (proj_b), external; requests GET /projects');
    expect(describeWork({ steps: [], jobs: [], requests: [] })).toBe('nothing the app tracks (no dub step, job or request)');
  });
});
