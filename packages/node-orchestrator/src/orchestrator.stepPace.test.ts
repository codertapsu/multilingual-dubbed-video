import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialPipelineState, setStepStatus, type PipelineState, type PipelineStepId, type Project } from '@videodubber/shared';

import { dubRuns } from './activity/dubRuns.js';
import { loadConfig } from './config.js';
import { EventBusRegistry } from './events.js';
import { LocalJobOrchestrator } from './orchestrator.js';
import { FakeMediaService, FakeSttProvider, FakeTranslationProvider, FakeTtsProvider, createProjectInput, fakeRegistry, writeDummyVideo } from './test/fixtures.js';
import { ProjectStore } from './workspace/projectStore.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);

let tmp: string;
let store: ProjectStore;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-steppace-'));
  store = new ProjectStore(path.join(tmp, 'projects'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A pipeline whose listed steps took these minutes, one after the other, the last ending at `endedAt`. */
function finished(projectId: string, minutes: [PipelineStepId, number, number?][], endedAt: number): PipelineState {
  let state = createInitialPipelineState(projectId, new Date(T0).toISOString());
  let t = endedAt - minutes.reduce((sum, [, m]) => sum + m, 0) * MIN;
  for (const [id, m, waited] of minutes) {
    state = setStepStatus(state, id, 'running', { startedAt: new Date(t).toISOString(), ...(waited ? { waitedMs: waited * MIN } : {}) }, new Date(t).toISOString());
    t += m * MIN;
    state = setStepStatus(state, id, 'completed', undefined, new Date(t).toISOString());
  }
  return state;
}

describe("a series part's time left learns from the series' other parts (claude-dubber, 2026-12-01, finding #19)", () => {
  it('reads what each step took per minute of each part, its waits for the card left out', async () => {
    const orchestrator = new LocalJobOrchestrator({
      config: loadConfig({ projectsDir: path.join(tmp, 'projects') }),
      store,
      media: new FakeMediaService(),
      registry: fakeRegistry(new FakeSttProvider([]), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)),
      bus: new EventBusRegistry(),
    });
    const video = await writeDummyVideo(tmp);
    const parent = await orchestrator.createProject(createProjectInput(video, { name: 'Tây Du Ký' }));
    const part = async (index: number, minutes: number): Promise<Project> => {
      const p = await orchestrator.createProject(createProjectInput(video, { name: `Tây Du Ký ${index}` }));
      const made: Project = {
        ...p,
        series: { role: 'part', parentId: parent.id, index, count: 4, seriesName: 'Tây Du Ký', recapEndMs: 0 },
        sourceRange: { startMs: 600 * MIN, endMs: (600 + minutes) * MIN },
      };
      await store.saveProject(made);
      return made;
    };
    const [p1, p2, p3, p4] = [await part(1, 30), await part(2, 60), await part(3, 60), await part(4, 45)];
    await store.saveProject({ ...parent, series: { role: 'parent', settings: {} as never, state: 'dubbing' as never, partIds: [p1.id, p2.id, p3.id, p4.id, 'gone'] } });
    // Part 1: half an hour of video, translated in 45 min. Part 2: 90 min, 30 of them waiting for the card.
    // Part 3: a slow one, rendered again a day later. Part 4 is the one running: its own steps are not learned from.
    await store.savePipeline(finished(p1.id, [['translation', 45], ['tts', 10]], T0 + 60 * MIN));
    await store.savePipeline(finished(p2.id, [['translation', 90, 30], ['tts', 20], ['render', 5]], T0 + 300 * MIN));
    let rerendered = finished(p3.id, [['translation', 120], ['tts', 20], ['render', 5]], T0 + 180 * MIN);
    const dayAfter = (min: number) => new Date(T0 + (24 * 60 + min) * MIN).toISOString();
    rerendered = setStepStatus(rerendered, 'render', 'pending', undefined, dayAfter(0));
    for (const id of ['translation', 'tts'] as const) rerendered = setStepStatus(rerendered, id, 'skipped', undefined, dayAfter(0));
    rerendered = setStepStatus(rerendered, 'render', 'running', undefined, dayAfter(0));
    rerendered = setStepStatus(rerendered, 'render', 'completed', undefined, dayAfter(7));
    await store.savePipeline(rerendered);
    await store.savePipeline(finished(p4.id, [['translation', 1]], T0 + 400 * MIN));

    const learned = vi.spyOn(dubRuns, 'setTypicalPace');
    const learn = (p: Project) => (orchestrator as unknown as { learnStepPace(p: Project): Promise<void> }).learnStepPace(p);
    await learn(p4);
    // Seconds per minute of video. To translate: 90, 60, and the re-rendered part's 120 (kept past its
    // skip), median 90. To render: 5 and the re-render's 7.
    expect(learned).toHaveBeenCalledWith(p4.id, { translation: 90, tts: 20, render: 6 }, 45);

    // Not a part (nothing to learn from), or a part of a series that is gone: the whole-run pace stands.
    learned.mockClear();
    await learn(parent);
    await learn({ ...p4, series: { ...(p4.series as Extract<Project['series'], { role: 'part' }>), parentId: 'gone' } });
    expect(learned).not.toHaveBeenCalled();
  });
});
