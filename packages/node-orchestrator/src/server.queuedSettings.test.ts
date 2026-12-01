import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Project } from '@videodubber/shared';

import { loadConfig } from './config.js';
import { EventBusRegistry } from './events.js';
import { LocalJobOrchestrator } from './orchestrator.js';
import { createServer } from './server.js';
import {
  createProjectInput,
  FakeMediaService,
  FakeSttProvider,
  FakeTranslationProvider,
  FakeTtsProvider,
  fakeMediaInfo,
  fakeRegistry,
  writeDummyVideo,
} from './test/fixtures.js';
import { ProjectStore } from './workspace/projectStore.js';

/**
 * PUT /projects/:id/settings on a dub waiting in the queue: its mix and render
 * change where it waits, anything else is refused with what to do. A queued
 * part refused even its subtitle band, while the series' applyToParts changed
 * it there (claude-dubber, 2026-11-27).
 */
describe('settings of a dub waiting in the queue', () => {
  let tmp: string;
  let app: FastifyInstance;
  let orchestrator: LocalJobOrchestrator;

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-server-queued-'));
    const config = loadConfig({ projectsDir: path.join(tmp, 'projects'), configDir: path.join(tmp, 'config'), modelsDir: path.join(tmp, 'models') });
    const media = new FakeMediaService({ mediaInfo: fakeMediaInfo(60_000) });
    // The queue paused: a dub that is started waits there.
    orchestrator = new LocalJobOrchestrator({
      config,
      store: new ProjectStore(config.projectsDir),
      media,
      registry: fakeRegistry(new FakeSttProvider([]), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)),
      bus: new EventBusRegistry(),
      setup: { getPreferences: async () => ({ autoUpdate: true, concurrency: { mode: 'manual' as const, maxProjects: 1, paused: true } }) },
    });
    app = await createServer({ config, media, orchestrator });
  });

  afterEach(async () => {
    await app.close();
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('takes a change to the mix or render where it waits, and refuses the rest saying how', async () => {
    const project = (await app.inject({ method: 'POST', url: '/projects', payload: createProjectInput(await writeDummyVideo(tmp)) })).json() as Project;
    const started = await app.inject({ method: 'POST', url: `/projects/${project.id}/run` });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ queued: true });

    const band = { coverBand: { y: 0.827, h: 0.13 } };
    const mix = await app.inject({ method: 'PUT', url: `/projects/${project.id}/settings`, payload: { burnSubtitleStyle: band } });
    expect(mix.statusCode).toBe(200);
    expect((mix.json() as { project: Project }).project.settings.burnSubtitleStyle).toMatchObject(band);
    // Still waiting its turn: changed where it waits, not taken out.
    expect(orchestrator.workOn(project.id)).toBe('queued');

    // A change the queue's choice depends on (the voice and its engine): refused, with what to do.
    const voice = await app.inject({ method: 'PUT', url: `/projects/${project.id}/settings`, payload: { ttsVoiceId: 'another-voice' } });
    expect(voice.statusCode).toBeGreaterThanOrEqual(400);
    const { error } = voice.json() as { error: { code: string; message: string; remediation?: string } };
    expect(error.code).toBe('RUN_IN_PROGRESS');
    expect(error.message).toContain('only its mix and render settings can change there');
    expect(error.remediation).toContain('pause it (it keeps its work)');
    await orchestrator.cancelJob(project.id);
  });

  it("gives a series' sheet to a part waiting in the queue, where it waits (claude-dubber, 2026-12-01, #14)", async () => {
    // A ban on "tôi" reached Tây Du Ký's queued parts only by pausing them.
    const video = await writeDummyVideo(tmp);
    const make = async (name: string) =>
      (await app.inject({ method: 'POST', url: '/projects', payload: createProjectInput(video, { name }) })).json() as Project;
    const parent = await make('Series');
    const part = await make('Series - Phần 01');
    const parentJson = path.join(parent.workspaceDir, 'project.json');
    const doc = JSON.parse(await fsp.readFile(parentJson, 'utf8')) as Record<string, unknown>;
    doc.series = { role: 'parent', settings: { minMinutes: 15, maxMinutes: 20, recapSec: 4, autoStart: false, aiProviderId: 'none' }, state: 'parts', partIds: [part.id] };
    await fsp.writeFile(parentJson, JSON.stringify(doc));
    expect((await app.inject({ method: 'POST', url: `/projects/${part.id}/run` })).json()).toMatchObject({ queued: true });

    const context = { pronounGuide: 'Ngộ Không xưng "lão Tôn"', bannedWords: [' tôi ', 'Tôi', 'bạn'], allowedPhrases: ['bạn bè'] };
    const res = await app.inject({ method: 'PUT', url: `/projects/${parent.id}/translation-context?applyToParts=true`, payload: { context } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { context: Record<string, unknown>; parts: unknown[] };
    // Kept tidy: trimmed, one "tôi".
    expect(body.context).toMatchObject({ bannedWords: ['tôi', 'bạn'], allowedPhrases: ['bạn bè'] });
    expect(body.parts).toEqual([{ projectId: part.id, index: 1, ok: true, queued: true }]);
    const partSheet = (await app.inject({ method: 'GET', url: `/projects/${part.id}/translation-context` })).json() as { context: Record<string, unknown> };
    expect(partSheet.context).toEqual(body.context);
    // Still waiting its turn.
    expect(orchestrator.workOn(part.id)).toBe('queued');

    // The same sheet again: the part says it already had it.
    const again = await app.inject({ method: 'PUT', url: `/projects/${parent.id}/translation-context?applyToParts=true`, payload: { context } });
    expect((again.json() as { parts: unknown[] }).parts).toEqual([{ projectId: part.id, index: 1, ok: true, queued: true, unchanged: true }]);
    await orchestrator.cancelJob(part.id);
  });
});
