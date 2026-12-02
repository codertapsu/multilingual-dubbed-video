import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { HIGH_WATER_BYTES, ProcessStarter, WORKER_SOURCE, type SpawnedChild } from './offLoopSpawn.js';

const NODE = process.execPath;

interface Outcome {
  stdout: Buffer;
  stderr: Buffer;
  events: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException;
}

function settle(child: SpawnedChild, onFirstChunk?: () => void): Promise<Outcome> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const events: string[] = [];
    let error: NodeJS.ErrnoException | undefined;
    child.stdout?.on('data', (chunk) => {
      if (out.length === 0) onFirstChunk?.();
      out.push(chunk);
    });
    child.stderr?.on('data', (chunk) => err.push(chunk));
    child.on('error', (e) => {
      events.push('error');
      error = e;
    });
    child.on('exit', () => events.push('exit'));
    child.on('close', (code, signal) => {
      events.push('close');
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), events, code, signal, error });
    });
  });
}

describe('spawnOffLoop: ffmpeg started on a thread of its own', () => {
  it('relays the output, the exit and the close of a process it started', async () => {
    const starter = new ProcessStarter();
    const r = await settle(starter.spawn(NODE, ['-e', "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"]));
    expect(starter.mode).toBe('worker');
    expect(r.stdout.toString()).toBe('out');
    expect(r.stderr.toString()).toBe('err');
    expect(r.events).toEqual(['exit', 'close']);
    expect([r.code, r.signal]).toEqual([3, null]);
  });

  it("holds its own thread, not the caller's loop, while a process is being created", async () => {
    // Defender scanning the 168 MB ffmpeg.exe inside CreateProcessW, played
    // by a creation that takes 800 ms on the starter's thread.
    const slow = WORKER_SOURCE.replace(
      "const { spawn } = require('node:child_process');",
      "const cp = require('node:child_process');\nconst spawn = (...a) => { const until = Date.now() + 800; while (Date.now() < until); return cp.spawn(...a); };",
    );
    expect(slow).not.toBe(WORKER_SOURCE);
    const starter = new ProcessStarter(slow);
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 10);
    const t0 = performance.now();
    const child = starter.spawn(NODE, ['-e', '']);
    const held = performance.now() - t0;
    const r = await settle(child);
    const took = performance.now() - t0;
    clearInterval(timer);
    expect(r.code).toBe(0);
    expect(took).toBeGreaterThanOrEqual(800);
    expect(held).toBeLessThan(100);
    expect(longest).toBeLessThan(300);
  });

  it('hands a large output over whole, and stops reading while the reader is behind', async () => {
    // 24 chunks of 1,028,096 bytes (251 x 4096): byte k of the stream is k % 251.
    const script =
      'const b = Buffer.alloc(251 * 4096); for (let i = 0; i < b.length; i++) b[i] = i % 251; let n = 24;' +
      "const w = () => { while (n > 0) { n--; if (!process.stdout.write(b)) return process.stdout.once('drain', w); } }; w();";
    const starter = new ProcessStarter();
    const r = await settle(starter.spawn(NODE, ['-e', script]), () => {
      // A reader that falls behind: the worker must stop past the high water.
      const until = performance.now() + 600;
      while (performance.now() < until);
    });
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBe(24 * 251 * 4096);
    expect(r.stdout.length).toBeGreaterThan(2 * HIGH_WATER_BYTES);
    let wrong = -1;
    for (let k = 0; k < r.stdout.length; k++) {
      if (r.stdout[k] !== k % 251) {
        wrong = k;
        break;
      }
    }
    expect(wrong).toBe(-1);
    expect(starter.pauses).toBeGreaterThanOrEqual(1);
  });

  it('kills a running process, and says nothing more is running', async () => {
    const starter = new ProcessStarter();
    const child = starter.spawn(NODE, ['-e', 'setInterval(() => {}, 1000)']);
    const done = settle(child);
    expect(child.kill('SIGKILL')).toBe(true);
    const r = await done;
    expect(r.signal).toBe('SIGKILL');
    expect(r.code).toBeNull();
    expect(child.kill('SIGKILL')).toBe(false);
  });

  it('reports a missing binary as ENOENT, then closes, as spawn does', async () => {
    const r = await settle(new ProcessStarter().spawn(join(tmpdir(), 'vd-no-such-binary-5f1e'), ['-version']));
    expect(r.error?.code).toBe('ENOENT');
    expect(r.events).toEqual(['error', 'close']);
  });

  it('gives the process the environment as it is now', async () => {
    const starter = new ProcessStarter();
    await settle(starter.spawn(NODE, ['-e', '']));
    process.env.VD_OFF_LOOP_PROBE = 'set after the thread started';
    try {
      const r = await settle(starter.spawn(NODE, ['-e', "process.stdout.write(process.env.VD_OFF_LOOP_PROBE ?? '')"]));
      expect(r.stdout.toString()).toBe('set after the thread started');
    } finally {
      delete process.env.VD_OFF_LOOP_PROBE;
    }
  });

  it('leaves out an ignored stream', async () => {
    const child = new ProcessStarter().spawn(NODE, ['-e', "process.stdout.write('version'); process.stderr.write('noise')"], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    expect(child.stderr).toBeNull();
    const r = await settle(child);
    expect(r.stdout.toString()).toBe('version');
  });

  it('starts the processes on the caller\'s loop when its thread cannot start, and every later one', async () => {
    const starter = new ProcessStarter("throw new Error('no thread here');");
    const first = await settle(starter.spawn(NODE, ['-e', "process.stdout.write('first')"]));
    expect(starter.mode).toBe('loop');
    expect(first.stdout.toString()).toBe('first');
    expect(first.events).toEqual(['exit', 'close']);
    const second = await settle(starter.spawn(NODE, ['-e', "process.stdout.write('second')"]));
    expect(second.stdout.toString()).toBe('second');
  });

  it('fails the processes it may have started when its thread stops, rather than starting them twice', async () => {
    // It stops 50 ms after taking the process: after its 'ready', whose
    // message travels apart from the thread's error.
    const starter = new ProcessStarter(
      "const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ type: 'ready' });" +
        "parentPort.on('message', () => setTimeout(() => { throw new Error('boom'); }, 50));",
    );
    const r = await settle(starter.spawn(NODE, ['-e', '']));
    expect(r.error?.message).toMatch(/process starter stopped: boom/);
    expect(r.events).toEqual(['error', 'close']);
    expect(starter.mode).toBe('worker');
  });

  it('is how every ffmpeg of the media worker starts: none is spawned on the loop', () => {
    for (const file of ['exec.ts', 'subtitlePresence.ts', 'waveform.ts']) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
      expect(source, file).not.toMatch(/\bspawn\(|node:child_process/);
      expect(source, file).toMatch(/spawnOffLoop\(/);
    }
  });
});
