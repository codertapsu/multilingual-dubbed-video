/**
 * An engine's start: when to stop waiting for it, and what a start that ran
 * out of time means. TranslateGemma 27B was loaded and listening 23 s into
 * its start on 2026-11-29 (13:14:03Z), but the backend's event loop was
 * frozen for 15.8 s and then 8.2 s, so its probes hardly ran: the 60-s wait
 * ran out on a ready engine, the backend killed it, called that "stopped while
 * starting (process killed by SIGTERM)", wrote the CUDA build off for the
 * rest of the session, and told the user to reinstall it.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EngineManager, engineSaysListening, waitForEngineReady } from './engineManager.js';
import { fallbackWarning } from './fallbackWarning.js';
import { EnginePackStore } from './enginePackStore.js';

describe('waitForEngineReady', () => {
  /** A clock that moves only when the wait sleeps, and probes that answer when told. */
  function rig(opts: { readyAt?: number; crashAt?: number; outputUntil?: number; listeningAt?: number; timeoutMs?: number }) {
    let t = 0;
    const probes: (number | undefined)[] = [];
    const wait = waitForEngineReady({
      probe: async (timeoutMs) => {
        probes.push(timeoutMs);
        return opts.readyAt !== undefined && t >= opts.readyAt;
      },
      crashed: () => opts.crashAt !== undefined && t >= opts.crashAt,
      // Output every half second until `outputUntil`, then silence.
      lastOutputAt: () => (opts.outputUntil === undefined ? 0 : Math.min(t, opts.outputUntil)),
      listeningAt: () => (opts.listeningAt !== undefined && t >= opts.listeningAt ? opts.listeningAt : undefined),
      timeoutMs: opts.timeoutMs ?? 60_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    return { wait, probes, at: () => t };
  }

  it('is ready as soon as the engine answers', async () => {
    const r = rig({ readyAt: 3_000 });
    expect(await r.wait).toBe(true);
    expect(r.at()).toBe(3_000);
  });

  it('ends at once when the engine dies', async () => {
    const r = rig({ crashAt: 1_000 });
    expect(await r.wait).toBe(false);
    expect(r.at()).toBe(1_000);
  });

  it('gives a silent engine its time, then one last patient probe', async () => {
    const r = rig({});
    expect(await r.wait).toBe(false);
    expect(r.at()).toBe(60_000);
    expect(r.probes.at(-1)).toBe(10_000);
  });

  it('waits on while the engine is still writing (a big model loading), and sees it answer', async () => {
    const r = rig({ outputUntil: 90_000, readyAt: 100_000 });
    expect(await r.wait).toBe(true);
    expect(r.at()).toBe(100_000);
  });

  it('gives an engine that says it is listening a full wait from then', async () => {
    const r = rig({ listeningAt: 55_000, readyAt: 80_000 });
    expect(await r.wait).toBe(true);
  });

  it('never waits past its cap, whatever the engine says', async () => {
    const r = rig({ outputUntil: Number.MAX_SAFE_INTEGER });
    expect(await r.wait).toBe(false);
    expect(r.at()).toBe(10 * 60_000);
  });

  it('reads each runtime\'s "listening" line', () => {
    expect(engineSaysListening('0.23.044.894 I srv  server_on_li: listening on http://127.0.0.1:53361')).toBe(true);
    expect(engineSaysListening('whisper server listening at http://127.0.0.1:61234')).toBe(true);
    expect(engineSaysListening('INFO:     Uvicorn running on http://127.0.0.1:52000 (Press CTRL+C to quit)')).toBe(true);
    expect(engineSaysListening('srv    load_model: loading model')).toBe(false);
  });
});

describe('a start that ran out of time', () => {
  let dir: string;
  let store: EnginePackStore;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vd-engine-start-'));
    store = new EnginePackStore(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function install(id: string): Promise<void> {
    const p = store.packDir(id);
    const file = path.join(p, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '');
    await store.add({ id, path: p, installedAt: '2026-11-07T00:00:00Z' });
  }

  /**
   * CUDA says it is listening and never answers; `dies` makes it exit by
   * itself instead, `silent` never says a word nor answers (a driver it
   * cannot use). The memory is free, whatever this computer's is.
   */
  function manager(cuda: 'slow' | 'dies' | 'silent') {
    const fallbacks: { packId: string; reason: string }[] = [];
    const launches: string[] = [];
    const healthy = new Set<number>();
    let port = 54000;
    const m = new EngineManager({
      store,
      allocatePort: async () => port++,
      healthProbe: async (url) => healthy.has(Number(new URL(url).port)),
      spawnImpl: (cmd, args) => {
        const packId = path.basename(path.dirname(cmd));
        launches.push(packId);
        const ownPort = Number(args[args.indexOf('--port') + 1]);
        const listeners: { data?: (d: Buffer) => void; exit?: (code: number | null, signal: string | null) => void } = {};
        if (packId === 'llama-cpp-cuda') {
          setTimeout(() => {
            if (cuda === 'slow') listeners.data?.(Buffer.from(`srv  server_on_li: listening on http://127.0.0.1:${ownPort}\n`));
            else if (cuda === 'dies') listeners.exit?.(1, null);
          }, 5);
        } else {
          healthy.add(ownPort);
        }
        return {
          on: (event: string, cb: (code: number | null, signal: string | null) => void) => {
            if (event === 'exit') listeners.exit = cb;
          },
          once: (event: string, cb: () => void) => {
            if (event === 'exit') {
              const before = listeners.exit;
              listeners.exit = (code, signal) => {
                before?.(code, signal);
                cb();
              };
            }
          },
          stderr: { on: (_: string, cb: (d: Buffer) => void) => (listeners.data = cb) },
          // The backend's own stop: SIGTERM, which the exit handler sees as "killed".
          kill: (signal?: string) => {
            setTimeout(() => listeners.exit?.(null, signal ?? 'SIGTERM'), 1);
            return true;
          },
        } as never;
      },
      onFallback: (f) => fallbacks.push({ packId: f.packId, reason: f.reason }),
      startTimeoutMs: 150,
      freeRamShare: () => 0.6,
    });
    return { m, fallbacks, launches };
  }

  it('falls back for this step only, says the computer was busy, and tries the GPU build again next time', async () => {
    await install('llama-cpp-cuda');
    await install('llama-cpp-vulkan');
    const { m, fallbacks, launches } = manager('slow');
    await m.ensureRunningFirstUsable(['llama-cpp-cuda', 'llama-cpp-vulkan'], { exclusive: true, ownerId: 'dub-1' });
    expect(fallbacks).toEqual([{ packId: 'llama-cpp-cuda', reason: 'slow' }]);
    expect(m.unusablePackIds()).toEqual([]);
    await m.stopAll();
    await m.ensureRunningFirstUsable(['llama-cpp-cuda', 'llama-cpp-vulkan'], { exclusive: true, ownerId: 'dub-1' });
    expect(launches).toEqual(['llama-cpp-cuda', 'llama-cpp-vulkan', 'llama-cpp-cuda', 'llama-cpp-vulkan']);
    await m.stopAll();
  });

  it('names the wait that ran out, never the kill that followed it', async () => {
    await install('llama-cpp-cuda');
    const { m } = manager('slow');
    await expect(m.ensureRunning('llama-cpp-cuda')).rejects.toMatchObject({
      message: expect.stringContaining('said it was listening but did not answer in time'),
    });
    await expect(m.ensureRunning('llama-cpp-cuda')).rejects.not.toMatchObject({
      message: expect.stringContaining('stopped while starting'),
    });
  });

  it.each(['dies', 'silent'] as const)('still writes off an engine that %s while starting', async (how) => {
    await install('llama-cpp-cuda');
    await install('llama-cpp-vulkan');
    const { m, fallbacks } = manager(how);
    await m.ensureRunningFirstUsable(['llama-cpp-cuda', 'llama-cpp-vulkan'], { exclusive: true, ownerId: 'dub-1' });
    expect(fallbacks).toEqual([{ packId: 'llama-cpp-cuda', reason: 'failed' }]);
    expect(m.unusablePackIds()).toEqual(['llama-cpp-cuda']);
    await m.stopAll();
  });

  it('warns without "reinstall"', () => {
    for (const reason of ['slow', 'ram'] as const) {
      const w = fallbackWarning({ packId: 'llama-cpp-cuda', reason });
      expect(w.key).toBe(`warning.gpu-fallback-${reason}`);
      expect(w.message).toContain('Nothing needs reinstalling');
      expect(w.message).not.toMatch(/reinstall it/i);
    }
  });
});

describe('a crash at start with the computer short of memory (claude-dubber, 2026-11-30)', () => {
  let dir: string;
  let store: EnginePackStore;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vd-engine-ram-'));
    store = new EnginePackStore(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function install(id: string): Promise<void> {
    const p = store.packDir(id);
    const file = path.join(p, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '');
    await store.add({ id, path: p, installedAt: '2026-11-07T00:00:00Z' });
  }

  function manager(crash: 'once' | 'always', freeRam: number) {
    const launches: string[] = [];
    const fallbacks: { packId: string; reason: string }[] = [];
    const healthy = new Set<number>();
    let port = 55000;
    let cudaStarts = 0;
    const m = new EngineManager({
      store,
      allocatePort: async () => port++,
      healthProbe: async (url) => healthy.has(Number(new URL(url).port)),
      spawnImpl: (cmd, args) => {
        const packId = path.basename(path.dirname(cmd));
        launches.push(packId);
        const ownPort = Number(args[args.indexOf('--port') + 1]);
        const listeners: { data?: (d: Buffer) => void; exit?: (code: number | null, signal: string | null) => void } = {};
        const crashes = packId === 'llama-cpp-cuda' && (crash === 'always' || cudaStarts++ === 0);
        if (crashes) {
          setTimeout(() => {
            listeners.data?.(Buffer.from('whisper_init_state: kv pad  size  =    3.15 MB\n'));
            listeners.exit?.(3221226505, null);
          }, 5);
        } else {
          healthy.add(ownPort);
        }
        return {
          on: (event: string, cb: (code: number | null, signal: string | null) => void) => {
            if (event === 'exit') listeners.exit = cb;
          },
          once: (event: string, cb: () => void) => {
            if (event === 'exit') {
              const before = listeners.exit;
              listeners.exit = (code, signal) => {
                before?.(code, signal);
                cb();
              };
            }
          },
          stderr: { on: (_: string, cb: (d: Buffer) => void) => (listeners.data = cb) },
          kill: (signal?: string) => {
            setTimeout(() => listeners.exit?.(null, signal ?? 'SIGTERM'), 1);
            return true;
          },
        } as never;
      },
      onFallback: (f) => fallbacks.push({ packId: f.packId, reason: f.reason }),
      startTimeoutMs: 150,
      freeRamShare: () => freeRam,
      ramRetryDelayMs: 5,
    });
    return { m, launches, fallbacks };
  }

  it('is tried once more, and comes up', async () => {
    await install('llama-cpp-cuda');
    const { m, launches } = manager('once', 0.1);
    await expect(m.ensureRunning('llama-cpp-cuda')).resolves.toContain('55001');
    expect(launches).toEqual(['llama-cpp-cuda', 'llama-cpp-cuda']);
    await m.stopAll();
  });

  it('with the memory free, a crash is not retried', async () => {
    await install('llama-cpp-cuda');
    const { m, launches } = manager('once', 0.6);
    await expect(m.ensureRunning('llama-cpp-cuda')).rejects.toMatchObject({ message: expect.stringContaining('stopped while starting') });
    expect(launches).toEqual(['llama-cpp-cuda']);
  });

  it('crashing twice falls back for this step, says the memory was short, and is never written off', async () => {
    await install('llama-cpp-cuda');
    await install('llama-cpp-vulkan');
    const { m, launches, fallbacks } = manager('always', 0.1);
    await m.ensureRunningFirstUsable(['llama-cpp-cuda', 'llama-cpp-vulkan'], { exclusive: true, ownerId: 'dub-1' });
    expect(launches).toEqual(['llama-cpp-cuda', 'llama-cpp-cuda', 'llama-cpp-vulkan']);
    expect(fallbacks).toEqual([{ packId: 'llama-cpp-cuda', reason: 'ram' }]);
    expect(m.unusablePackIds()).toEqual([]);
    await expect(m.ensureRunning('llama-cpp-cuda')).rejects.toMatchObject({
      appError: { remediation: expect.stringContaining('Nothing needs reinstalling') },
    });
    await m.stopAll();
  });
});
