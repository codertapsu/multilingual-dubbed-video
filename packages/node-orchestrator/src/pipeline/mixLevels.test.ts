/**
 * What the mix is asked for (2026-11-29: end users could not hear the dubbed
 * voices): the original down over the dub's own lines by a set depth, deep
 * under the original's dialogue and a dip under music and effects, and the
 * video at the project's loudness.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OutputLoudness, Project } from '@videodubber/shared';
import { EventBusRegistry } from '../events.js';
import { ProjectLogger } from '../logging.js';
import type { DuckAndMixInput, SeparationService } from '../media.js';
import {
  FakeMediaService,
  FakeSttProvider,
  FakeTranslationProvider,
  FakeTtsProvider,
  createProjectInput,
  defaultSettings,
  fakeMediaInfo,
  fakeRegistry,
  makeSegments,
  writeDummyVideo,
} from '../test/fixtures.js';
import { ProjectStore } from '../workspace/projectStore.js';
import { PipelineRunner } from './runner.js';

let tmp: string;
let store: ProjectStore;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-mix-levels-'));
  store = new ProjectStore(path.join(tmp, 'projects'));
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Dub three lines (0-1 s, 1.2-2 s, 6-7 s) and return what the mix was given. */
async function mixOf(settings: Partial<Project['settings']>, separation?: SeparationService): Promise<DuckAndMixInput> {
  const project = await store.createProject(createProjectInput(await writeDummyVideo(tmp), { settings: defaultSettings(settings) }));
  const paths = store.paths(project.id);
  const media = new FakeMediaService({ mediaInfo: fakeMediaInfo(10_000) });
  const mixes: DuckAndMixInput[] = [];
  const mix = media.duckAndMix.bind(media);
  media.duckAndMix = async (input: DuckAndMixInput) => {
    mixes.push(input);
    return mix(input);
  };
  const registry = fakeRegistry(
    new FakeSttProvider(makeSegments([[0, 1000, 'One'], [1200, 2000, 'Two'], [6000, 7000, 'Three']])),
    new FakeTranslationProvider(),
    new FakeTtsProvider(() => 700),
  );
  const bus = new EventBusRegistry().get(project.id);
  const runner = new PipelineRunner({
    store,
    media,
    registry,
    bus,
    logger: new ProjectLogger(paths.pipelineLog, bus),
    ...(separation ? { separation } : {}),
  });
  await runner.run(project, { signal: new AbortController().signal });
  expect(mixes).toHaveLength(1);
  return mixes[0]!;
}

describe('the mix keeps the dub on top', () => {
  it('lowers the original deep over the dub lines (one dip for close lines), and makes the video -14 LUFS', async () => {
    const input = await mixOf({ originalAudioMode: 'keep', duckOriginalAudio: true, duckingLevelDb: -12 });
    expect(input).toMatchObject({ includeBackground: true, duck: true, duckingLevelDb: -12, duckDepthDb: -20, targetLufs: -14 });
    // The first two lines (a 0.2 s gap) share one window; the third has its own.
    expect(input.voiceWindows).toHaveLength(2);
    expect(input.voiceWindows![0]!.startMs).toBe(0);
    expect(input.voiceWindows![1]!.startMs).toBe(5850);
  });

  it('makes the video as loud as the project asks', async () => {
    const levels: [OutputLoudness, number][] = [
      ['louder', -11],
      ['quieter', -16],
    ];
    for (const [outputLoudness, lufs] of levels) {
      expect((await mixOf({ outputLoudness })).targetLufs).toBe(lufs);
    }
  });

  it('dips the music and effects under each line when the voices are replaced, at full level between them', async () => {
    const separation: SeparationService = {
      separate: async (_original, dir) => ({ vocalsPath: path.join(dir, 'vocals.wav'), accompanimentPath: path.join(dir, 'accompaniment.wav') }),
    } as SeparationService;
    const input = await mixOf({ originalAudioMode: 'replace-vocals' }, separation);
    expect(input.originalAudio).toMatch(/accompaniment\.wav$/);
    expect(input).toMatchObject({ duck: true, duckingLevelDb: 0, duckDepthDb: -10 });
    expect(input.voiceWindows!.length).toBeGreaterThan(0);
  });
});
