/**
 * Where dubs that stopped go back in the queue, and what they wait for there.
 *
 * - Classified by what is left: a dub paused at its mix needs no engine on
 *   the graphics card. Classified from the start, a re-render put back at the
 *   head of the queue waited as "gpu-turns" (claude-dubber, 2026-11-28).
 * - After a crash, the dubs it stopped go first, in their series' order:
 *   resumed beside the queue's own start, "each backend restart started later
 *   parts first" (the same report).
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorException, createInitialPipelineState, PIPELINE_STEP_IDS, type PipelineStepId } from '@videodubber/shared';
import { LocalJobOrchestrator } from './orchestrator.js';
import { loadConfig } from './config.js';
import { EventBusRegistry } from './events.js';
import { ProjectStore } from './workspace/projectStore.js';
import { inStartOrder } from './scheduler/startOrder.js';
import type { ProviderRegistry } from './providers/registry.js';
import {
  FakeMediaService,
  FakeSttProvider,
  FakeTranslationProvider,
  FakeTtsProvider,
  createProjectInput,
  fakeRegistry,
  makeSegments,
  writeDummyVideo,
} from './test/fixtures.js';

let tmp: string;
let store: ProjectStore;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-queue-resume-'));
  store = new ProjectStore(path.join(tmp, 'projects'));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

type Concurrency = { mode: 'manual'; maxProjects: number; paused?: boolean };

function orchestrator(concurrency: Concurrency, registry: ProviderRegistry, extra: { lightSlots?: () => number } = {}): LocalJobOrchestrator {
  return new LocalJobOrchestrator({
    config: loadConfig({ projectsDir: path.join(tmp, 'projects') }),
    store,
    media: new FakeMediaService(),
    registry,
    bus: new EventBusRegistry(),
    setup: { getPreferences: async () => ({ autoUpdate: true, concurrency }) },
    ...extra,
  });
}

/** Speech-to-text on whisper.cpp and the voices on a heavy engine: GPU steps. */
function gpuRegistry(): ProviderRegistry {
  return fakeRegistry(
    Object.assign(new FakeSttProvider(makeSegments([[0, 1000, 'hi']])), { requiresEnginePack: 'whisper-cpp' }),
    new FakeTranslationProvider(),
    Object.assign(new FakeTtsProvider(() => 900), { requiresEnginePack: 'local-llm' }),
  );
}

/** Speech-to-text that goes on until its run is paused. */
class EndlessStt extends FakeSttProvider {
  constructor() {
    super([]);
  }
  override async transcribe(_input: unknown, signal?: AbortSignal): Promise<never> {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new AppErrorException('CANCELLED', 'Paused.')), { once: true });
    });
  }
}

/** Saved as a dub paused at `step`, everything before it done. */
async function pausedAt(projectId: string, step: PipelineStepId): Promise<void> {
  const initial = createInitialPipelineState(projectId);
  const at = PIPELINE_STEP_IDS.indexOf(step);
  const steps = initial.steps.map((s, i) => (i < at ? { ...s, status: 'completed' as const, progressPercent: 100 } : s));
  await store.savePipeline({ ...initial, steps, status: 'paused', currentStep: step, pausedStep: step, pausedAt: new Date().toISOString() });
  await store.saveProject({ ...(await store.getProject(projectId)), status: 'paused' });
}

describe('a dub put back in the queue waits for what it has left', () => {
  it('a dub paused at its mix is a mix and a render, not a GPU dub, queued and after a restart', async () => {
    const concurrency: Concurrency = { mode: 'manual', maxProjects: 1, paused: true };
    const s = orchestrator(concurrency, gpuRegistry());
    const video = await writeDummyVideo(tmp);
    const remix = await s.createProject(createProjectInput(video, { name: 'Re-render' }));
    const fresh = await s.createProject(createProjectInput(video, { name: 'New' }));
    await pausedAt(remix.id, 'audio-mix');

    await s.runPipeline(remix.id);
    await s.runPipeline(fresh.id);
    expect(s.heavyStepsOf(remix.id)).toEqual([]);
    expect(s.heavyStepsOf(fresh.id)).toEqual(expect.arrayContaining(['stt', 'tts']));

    // The backend starts again: the queue is read back from disk.
    const again = orchestrator(concurrency, gpuRegistry());
    await again.reconcileQueue();
    expect((await again.queueState()).entries.map((e) => e.projectId)).toEqual([remix.id, fresh.id]);
    expect(again.heavyStepsOf(remix.id)).toEqual([]);
    expect(again.heavyStepsOf(fresh.id)).toEqual(expect.arrayContaining(['stt', 'tts']));
  });
});

describe('after a crash', () => {
  it('the dubs it stopped go first, in their series order, before any later part starts', async () => {
    const video = await writeDummyVideo(tmp);
    const make = orchestrator({ mode: 'manual', maxProjects: 1, paused: true }, fakeRegistry(new EndlessStt(), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)));
    const parts = [];
    for (const n of [1, 2, 3, 4]) parts.push(await make.createProject(createProjectInput(video, { name: `Phần ${n}` })));
    const [p1, p2, p3, p4] = parts.map((p) => p.id) as [string, string, string, string];
    const asPart = async (id: string, index: number, patch: object) =>
      store.saveProject({
        ...(await store.getProject(id)),
        series: { role: 'part', parentId: 'proj_series', index, count: 4, seriesName: 'Phong Thủy' },
        ...patch,
      });
    // Parts 3 and 4 waited in the queue; parts 1 and 2 were dubbing, part 1
    // saved last (its warnings), though it started first.
    await asPart(p3, 3, { status: 'queued', queue: { queuedAt: '2026-11-28T10:00:00.000Z', previousStatus: 'created' } });
    await asPart(p4, 4, { status: 'queued', queue: { queuedAt: '2026-11-28T10:00:01.000Z', previousStatus: 'created' } });
    await asPart(p2, 2, { status: 'running' });
    await asPart(p1, 1, { status: 'running' });

    // The shell restarted the backend after the crash: one dub at a time.
    const s = orchestrator({ mode: 'manual', maxProjects: 1 }, fakeRegistry(new EndlessStt(), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)));
    await s.reconcileQueue({ resumeInterrupted: true });
    await vi.waitFor(async () => expect((await s.queueState()).running.map((r) => r.projectId)).toEqual([p1]), { timeout: 15_000 });
    expect((await s.queueState()).entries.map((e) => e.projectId)).toEqual([p2, p3, p4]);
    await s.pauseAll(2000);
  }, 20_000);

  it('orders by when each was saved, a series\' parts in their own order among the places they hold', () => {
    const part = (id: string, index: number, updatedAt: string) => ({
      id,
      updatedAt,
      series: { role: 'part' as const, parentId: 's', index, count: 9, seriesName: 'S' },
    });
    const other = { id: 'other', updatedAt: '2026-11-28T10:00:02Z' };
    const saved = [part('p5', 5, '2026-11-28T10:00:03Z'), other, part('p4', 4, '2026-11-28T10:00:04Z'), part('p3', 3, '2026-11-28T10:00:01Z')];
    expect(inStartOrder(saved, (p) => p.updatedAt).map((p) => p.id)).toEqual(['p3', 'other', 'p4', 'p5']);
  });
});

describe('turns on the graphics card', () => {
  it('a part retried after its later part started still goes first; other dubs keep the order they started in', async () => {
    let rankOf: ((owner: string) => number | undefined) | undefined;
    const s = new LocalJobOrchestrator({
      config: loadConfig({ projectsDir: path.join(tmp, 'projects') }),
      store,
      media: new FakeMediaService(),
      registry: fakeRegistry(new EndlessStt(), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)),
      bus: new EventBusRegistry(),
      setup: { getPreferences: async () => ({ autoUpdate: true, concurrency: { mode: 'manual' as const, maxProjects: 3 } }) },
      engines: {
        heavyLaneOwner: () => undefined,
        releaseHeavyLane: () => undefined,
        setLaneWaiting: (_waits: unknown, order: (owner: string) => number | undefined) => {
          rankOf = order;
        },
      } as never,
    });
    const video = await writeDummyVideo(tmp);
    const p21 = await s.createProject(createProjectInput(video, { name: 'Phần 21' }));
    const other = await s.createProject(createProjectInput(video, { name: 'Khác' }));
    const p20 = await s.createProject(createProjectInput(video, { name: 'Phần 20' }));
    for (const [id, index] of [[p21.id, 21], [p20.id, 20]] as const) {
      await store.saveProject({
        ...(await store.getProject(id)),
        series: { role: 'part', parentId: 'proj_series', index, count: 29, seriesName: 'Phong Thủy' },
      });
    }
    await s.runPipeline(p21.id);
    await s.runPipeline(other.id);
    // Part 20 failed in its translation and is retried: it starts last.
    await s.runPipeline(p20.id);
    expect([p20.id, other.id, p21.id].map((id) => rankOf?.(id))).toEqual([0, 1, 2]);
    await s.pauseAll(2000);
  }, 20_000);
});

describe('mixes and renders side by side (the processor allocator, 2026-11-30)', () => {
  it.each([
    [2, true],
    [undefined, false],
  ] as const)('with %s light slot(s) from the allocator, a second re-render starts at once: %s', async (slots, both) => {
    const s = orchestrator({ mode: 'manual', maxProjects: 4 }, gpuRegistry(), slots ? { lightSlots: () => slots } : {});
    const video = await writeDummyVideo(tmp);
    const a = await s.createProject(createProjectInput(video, { name: 'Phần 1' }));
    const b = await s.createProject(createProjectInput(video, { name: 'Phần 2' }));
    await pausedAt(a.id, 'audio-mix');
    await pausedAt(b.id, 'audio-mix');

    const first = await s.runPipeline(a.id);
    const second = await s.runPipeline(b.id);

    expect(first.started).toBe(true);
    expect(second.started).toBe(both);
    await s.pauseAll(2000);
  });
});
