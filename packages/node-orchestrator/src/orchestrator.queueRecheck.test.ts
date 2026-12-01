/**
 * A dub held for what changes by itself starts once it has changed. A
 * re-render queued while memory was short waited 70 minutes after memory freed
 * up, labelled "no-slot", and run_next did nothing as it was first already
 * (claude-dubber, 2026-12-01, finding #15). The queue now looks again by
 * itself, at run_next and when its state is read.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranslationInput, TranslationProvider } from '@videodubber/shared';

import { activity } from './activity/registry.js';
import { loadConfig } from './config.js';
import { EventBusRegistry } from './events.js';
import { LocalJobOrchestrator } from './orchestrator.js';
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
import { ProjectStore } from './workspace/projectStore.js';

let tmp: string;
let store: ProjectStore;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-recheck-'));
  store = new ProjectStore(path.join(tmp, 'projects'));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Two dubs on the local LLM (both need the card, which they share): the first
 * holds in its translation until `release`, while memory reads as `short()`.
 */
function setup(short: () => boolean): { orchestrator: LocalJobOrchestrator; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fake = new FakeTranslationProvider();
  const translate = fake.translateSegments.bind(fake);
  const translator = Object.assign(fake, {
    requiresEnginePack: 'local-llm',
    translateSegments: async (input: TranslationInput) => {
      await gate;
      return translate(input);
    },
  }) as TranslationProvider;
  const orchestrator = new LocalJobOrchestrator({
    config: loadConfig({ projectsDir: path.join(tmp, 'projects') }),
    store,
    media: new FakeMediaService(),
    registry: fakeRegistry(new FakeSttProvider(makeSegments([[0, 1000, 'hi']])), translator, new FakeTtsProvider(() => 900)),
    bus: new EventBusRegistry(),
    pressure: short,
    setup: { getPreferences: async () => ({ autoUpdate: true, concurrency: { mode: 'manual' as const, maxProjects: 2, paused: false } }) },
  });
  return { orchestrator, release };
}

/** The first dub running, the second held because memory was short when it was asked for. */
async function heldForMemory(orchestrator: LocalJobOrchestrator, memory: { short: boolean }): Promise<{ first: string; second: string }> {
  const video = await writeDummyVideo(tmp);
  const first = (await orchestrator.createProject(createProjectInput(video, { name: 'Phần 3' }))).id;
  const second = (await orchestrator.createProject(createProjectInput(video, { name: 'Phần 2' }))).id;
  expect(await orchestrator.runPipeline(first)).toMatchObject({ started: true });
  memory.short = true;
  expect(await orchestrator.runPipeline(second)).toMatchObject({ queued: true });
  expect((await orchestrator.queueState()).entries).toEqual([expect.objectContaining({ projectId: second, reason: 'pressure' })]);
  // Its activity says so too, not only "Waiting in the queue".
  expect(activity.list({ projectId: second })[0]).toMatchObject({ state: 'waiting', message: 'Waiting: the computer is short of memory' });
  // Memory frees up: nothing happens by itself on 0.25.1.
  memory.short = false;
  return { first, second };
}

describe('a dub held for short memory starts once memory frees up (finding #15)', () => {
  it('the queue looks again by itself', async () => {
    const memory = { short: false };
    const { orchestrator, release } = setup(() => memory.short);
    const { first, second } = await heldForMemory(orchestrator, memory);
    expect(orchestrator.workOn(second)).toBe('queued');
    orchestrator.startQueueRecheck(50);
    await vi.waitFor(() => expect(orchestrator.workOn(second)).toBe('running'), { timeout: 5_000 });
    expect(orchestrator.workOn(first)).toBe('running');
    release();
    await vi.waitFor(async () => expect((await store.getProject(second)).status).toBe('completed'), { timeout: 15_000 });
    orchestrator.stopScheduler();
  });

  it('run_next starts it although it is first in line already', async () => {
    const memory = { short: false };
    const { orchestrator, release } = setup(() => memory.short);
    const { second } = await heldForMemory(orchestrator, memory);
    expect(await orchestrator.runNext(second)).toEqual({ position: 1 });
    await vi.waitFor(() => expect(orchestrator.workOn(second)).toBe('running'), { timeout: 5_000 });
    release();
    await vi.waitFor(async () => expect((await store.getProject(second)).status).toBe('completed'), { timeout: 15_000 });
  });

  it('reading the queue starts it, and says so instead of "Waiting for a free slot"', async () => {
    const memory = { short: false };
    const { orchestrator, release } = setup(() => memory.short);
    const { second } = await heldForMemory(orchestrator, memory);
    const state = await orchestrator.queueState();
    expect(state.entries).toEqual([expect.objectContaining({ projectId: second, message: 'Starting now.' })]);
    await vi.waitFor(() => expect(orchestrator.workOn(second)).toBe('running'), { timeout: 5_000 });
    release();
    await vi.waitFor(async () => expect((await store.getProject(second)).status).toBe('completed'), { timeout: 15_000 });
  });
});
