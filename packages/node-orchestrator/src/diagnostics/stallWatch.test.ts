import { describe, expect, it } from 'vitest';

import { describeWork, RequestSpans, STALL_WATCH_MS, StallWatch } from './stallWatch.js';

describe('the stall watch (five stalls of 2026-12-01 stayed unexplained)', () => {
  function watch(contextOf: (from: number, to: number) => string = () => 'dubs proj_a audio-mix') {
    let clock = 1000;
    const logs: string[] = [];
    const asked: [number, number][] = [];
    const w = new StallWatch({
      now: () => clock,
      wallNow: () => new Date('2026-12-01T21:18:03.000Z'),
      context: (from, to) => {
        asked.push([from, to]);
        return contextOf(from, to);
      },
      log: (m) => logs.push(m),
    });
    return { w, logs, asked, advance: (ms: number) => (clock += ms) };
  }

  it('says nothing while the ticks come on time, or a little late', () => {
    const { w, logs, advance } = watch();
    for (let i = 0; i < 10; i++) {
      advance(STALL_WATCH_MS + 150);
      expect(w.check()).toBeUndefined();
    }
    expect(logs).toEqual([]);
    expect(w.stalls()).toEqual([]);
  });

  it('logs a stall as it ends, with how long and what ran meanwhile', () => {
    const { w, logs, asked, advance } = watch();
    advance(STALL_WATCH_MS);
    w.check();
    advance(STALL_WATCH_MS + 2850);
    const record = w.check();
    expect(record).toEqual({ at: '2026-12-01T21:18:03.000Z', heldMs: 2850, during: 'dubs proj_a audio-mix' });
    expect(logs).toEqual(['[stall] the event loop was held for 2850 ms, until 2026-12-01T21:18:03.000Z, during: dubs proj_a audio-mix']);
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
