/**
 * The processor shared between what runs at once (cpuAllocator.ts), on the
 * PC that dubs the series: an i5-13400F, 16 threads, 6 performance cores.
 */
import { describe, expect, it } from 'vitest';
import { cpuLoadOf, ffmpegThreads, lightSlots, speakerParts, threadsLeft, type CpuLoad } from './cpuAllocator.js';

const pc = (enginesWorking: number, ffmpegJobs = 0): CpuLoad => ({ logicalThreads: 16, engineThreads: 6, enginesWorking, ffmpegJobs });

describe('the processor, shared', () => {
  it('gives the working engines their cores first, the system its two', () => {
    expect(threadsLeft(pc(0))).toBe(14);
    expect(threadsLeft(pc(1))).toBe(8);
    expect(threadsLeft(pc(3))).toBe(0);
  });

  it('runs two mixes or renders at once only while no engine works, and never under memory pressure', () => {
    expect(lightSlots(pc(0), false)).toBe(2);
    expect(lightSlots(pc(1), false)).toBe(1);
    expect(lightSlots(pc(0), true)).toBe(1);
    // A small machine has no room for two.
    expect(lightSlots({ logicalThreads: 4, engineThreads: 2, enginesWorking: 0, ffmpegJobs: 0 }, false)).toBe(1);
  });

  it('caps an ffmpeg job at its share instead of every core', () => {
    // Idle: two renders of 7 threads.
    expect(ffmpegThreads(pc(0), 2)).toBe(7);
    // Beside TranslateGemma on 6 cores: one render of 8, the engine keeps its own.
    expect(ffmpegThreads(pc(1), 1)).toBe(8);
    // Never under two, however busy.
    expect(ffmpegThreads(pc(3), 1)).toBe(2);
  });

  it('runs as many parts of speaker detection as fit in what is left, one at least (claude-dubber, 2026-11-30)', () => {
    // The 27.8-hour join alone, detecting its speakers: four parts, where it ran one.
    expect(speakerParts(pc(0), 2, false)).toBe(4);
    // Beside a translation: two.
    expect(speakerParts(pc(1), 1, false)).toBe(2);
    // Beside a translation and a render: one.
    expect(speakerParts(pc(1, 1), 1, false)).toBe(1);
    // Beside a render alone: two.
    expect(speakerParts(pc(0, 1), 2, false)).toBe(2);
    // Memory short: one, whatever runs.
    expect(speakerParts(pc(0), 2, true)).toBe(1);
  });
});

describe('the load, from what runs', () => {
  const base = { logicalThreads: 16, engineThreads: 6 as number | undefined, waitingForCard: () => false, onProcessor: () => false, otherCardHolder: undefined as string | undefined };

  it('counts a dub in an engine step, and an ffmpeg job by its step', () => {
    const load = cpuLoadOf({ ...base, runs: [{ projectId: 'a', step: 'translation' }, { projectId: 'b', step: 'render' }, { projectId: 'c', step: 'probe-video' }] });
    expect(load).toEqual({ logicalThreads: 16, engineThreads: 6, enginesWorking: 1, ffmpegJobs: 1 });
  });

  it('counts no dub detecting its own speakers, nor one waiting for the card, as an engine at work', () => {
    const load = cpuLoadOf({
      ...base,
      runs: [{ projectId: 'xk', step: 'stt' }, { projectId: 'sy', step: 'tts' }],
      onProcessor: (id) => id === 'xk',
      waitingForCard: (id) => id === 'sy',
    });
    expect(load.enginesWorking).toBe(0);
  });

  it('counts an edit or a preview holding the card, and assumes four engine cores until they are known', () => {
    const load = cpuLoadOf({ ...base, engineThreads: undefined, runs: [], otherCardHolder: 'editor:sy' });
    expect(load).toMatchObject({ engineThreads: 4, enginesWorking: 1 });
  });
});
