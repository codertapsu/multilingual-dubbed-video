import { describe, expect, it } from 'vitest';

import { cpuWords, StallProfiler, stallStacks, type CpuProfile } from './stallProfile.js';

/** A profile of `root > main > [busy > readFileSync, idle]`, sampled every 10 ms. */
function profile(samples: number[], endTime = 10_000_000): CpuProfile {
  const frame = (functionName: string, url = '', lineNumber = 0) => ({ functionName, url, lineNumber });
  return {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 5, 6] },
      { id: 2, callFrame: frame('runStep', 'file:///snapshot/server.js', 99), children: [3] },
      { id: 3, callFrame: frame('loadSheet', 'C:\\app\\server.js', 41), children: [4] },
      { id: 4, callFrame: frame('readFileSync', 'node:fs', 450) },
      { id: 5, callFrame: frame('(idle)') },
      { id: 6, callFrame: frame('(garbage collector)') },
    ],
    startTime: endTime - samples.length * 10_000,
    endTime,
    samples,
    timeDeltas: samples.map(() => 10_000),
  };
}

describe('what held a stall, from a sampling profile', () => {
  it('names the stacks of the stall, most samples first, the loop idling aside', () => {
    // 2 s idle, then 1.5 s: 120 samples in readFileSync, 30 in the collector.
    const samples = [...Array(200).fill(5), ...Array(120).fill(4), ...Array(30).fill(6)];
    expect(stallStacks(profile(samples), 1500)).toEqual([
      '80% readFileSync (node:fs:451) < loadSheet (server.js:42) < runStep (server.js:100)',
      '20% (garbage collector)',
    ]);
  });

  it('only the window: what ran before the stall does not count', () => {
    const samples = [...Array(100).fill(4), ...Array(50).fill(6)];
    expect(stallStacks(profile(samples), 500)).toEqual(['100% (garbage collector)']);
    expect(stallStacks({ ...profile([]), samples: [] }, 500)).toEqual([]);
  });

  it('cuts the window where the stall ended, not at a capture that came after the report (2026-12-02 22:31)', () => {
    // 1.5 s in readFileSync (the stall), then 1 s of the report's own work.
    const samples = [...Array(150).fill(4), ...Array(100).fill(6)];
    expect(stallStacks(profile(samples), 1500, 1000)).toEqual([
      '100% readFileSync (node:fs:451) < loadSheet (server.js:42) < runStep (server.js:100)',
    ]);
    // Cut at the capture, the report's work hid most of the stall.
    expect(stallStacks(profile(samples), 1500)).toEqual([
      '67% (garbage collector)',
      '33% readFileSync (node:fs:451) < loadSheet (server.js:42) < runStep (server.js:100)',
    ]);
  });

  it('says busy or waiting in words', () => {
    expect(cpuWords(1650, 1700)).toContain('computed for 1650 ms of it (work in JavaScript or a synchronous call)');
    expect(cpuWords(30, 1700)).toContain('only 30 ms of it (waiting');
  });

  it('keeps a real profile once armed, and names a busy function in the next stall', async () => {
    const logs: string[] = [];
    const profiler = new StallProfiler({ log: (m) => logs.push(m) });
    expect(await profiler.capture(100)).toBeUndefined(); // not armed: nothing kept yet
    await profiler.arm();
    try {
      // Hold the loop for 400 ms in a function with a name to find.
      const holdTheLoopForATest = (): number => {
        let x = 0;
        const until = Date.now() + 400;
        while (Date.now() < until) x += Math.sqrt(x + 1);
        return x;
      };
      holdTheLoopForATest();
      const stacks = await profiler.capture(400);
      expect(stacks?.join(' ')).toContain('holdTheLoopForATest');
      expect(logs[0]).toContain('keeping a light profile');
    } finally {
      profiler.stop();
    }
  });

  it('names the stall and not the report after it, when told where the stall ended (the real clocks agree)', async () => {
    const profiler = new StallProfiler({ log: () => undefined });
    await profiler.arm();
    try {
      const spin = (ms: number): number => {
        let x = 0;
        const until = Date.now() + ms;
        while (Date.now() < until) x += Math.sqrt(x + 1);
        return x;
      };
      const theStallItself = (): number => spin(400);
      const theReportAfterIt = (): number => spin(600);
      theStallItself();
      const endedAt = performance.now();
      theReportAfterIt();
      const stacks = (await profiler.capture(400, endedAt))?.join(' ') ?? '';
      expect(stacks).toContain('theStallItself');
      expect(stacks).not.toContain('theReportAfterIt');
    } finally {
      profiler.stop();
    }
  });
});
