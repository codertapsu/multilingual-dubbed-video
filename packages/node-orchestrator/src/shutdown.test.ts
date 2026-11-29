import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from './config.js';
import { createServer } from './server.js';
import { FakeMediaService } from './test/fixtures.js';

/**
 * Leaving while the window holds its event streams open, as it always does.
 * Every update and quit on Windows ended in the shell's kill 8 s after
 * /shutdown (shell.log, 2026-11-27 to 2026-11-29): the streams hijack their
 * reply, so the close waited for them for good, and the close hooks (the one
 * that stops the engines included) never ran. No worker is reachable here.
 */
const DEAD = 'http://127.0.0.1:5277';

let tmp: string;
let app: FastifyInstance;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-shutdown-'));
  app = await createServer({
    config: loadConfig({
      projectsDir: path.join(tmp, 'projects'),
      configDir: path.join(tmp, 'config'),
      modelsDir: path.join(tmp, 'models'),
      sttWorkerUrl: DEAD,
      translationWorkerUrl: DEAD,
      ttsWorkerUrl: DEAD,
    }),
    media: new FakeMediaService(),
  });
});

afterEach(async () => {
  await app.close().catch(() => undefined);
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function openStream(port: number, route: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: route, headers: { accept: 'text/event-stream', origin: 'http://tauri.localhost' } }, resolve)
      .on('error', reject);
  });
}

it('closes with the window event streams open, and ends them', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  const streams = await Promise.all(['/engines/events', '/setup/events', '/download/events'].map((r) => openStream(port, r)));
  const ended = streams.map(
    (s) =>
      new Promise<void>((resolve) => {
        s.on('data', () => undefined);
        s.on('error', () => resolve());
        s.on('close', () => resolve());
      }),
  );
  for (const s of streams) expect(s.headers['content-type']).toContain('text/event-stream');

  const outcome = await Promise.race([
    app.close().then(() => 'closed' as const),
    new Promise<'still open'>((resolve) => setTimeout(() => resolve('still open'), 3_000)),
  ]);
  expect(outcome).toBe('closed');
  await Promise.all(ended);
});
