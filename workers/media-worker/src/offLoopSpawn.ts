/**
 * ffmpeg and ffprobe started off the event loop.
 *
 * Node's spawn is synchronous on Windows: libuv calls CreateProcessW on the
 * calling thread, and Microsoft Defender scans the executable inside that call
 * whenever its cache no longer covers the file. The bundled ffmpeg.exe and
 * ffprobe.exe are 168 MB static builds. On the user's PC, idle, the first
 * launch of a fresh copy held the loop 0.74-0.92 s, as long as Defender
 * computed (859 ms of 875); the next launch took 9-20 ms (2026-12-02). In
 * production the backend froze for 4.6 s at 03:42 UTC that day, at the start
 * of a re-render's mix, with two translations loading the processor: the stall
 * profile read 96 % spawn < run < runFfmpeg. The media worker runs inside the
 * orchestrator, so every request, timer and dub waited with it.
 *
 * Here one worker thread, with a loop of its own, starts every such process: a
 * slow start holds that thread, never the backend. The child's output comes
 * back as messages (its memory handed over, not copied), with flow control:
 * past HIGH_WATER_BYTES this side has not yet taken, the worker stops reading
 * the child's pipes, so a reader that falls behind (the 72,000 frames of a
 * 4-hour video) slows ffmpeg as a pipe would instead of piling up in memory.
 * If the thread cannot start, the processes it was given start on this loop,
 * as before, and so does every later one.
 */

import { spawn as spawnOnLoop, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { SHARE_ENV, Worker } from 'node:worker_threads';

/** A child's stdin, stdout or stderr: a pipe, or nothing. */
export type StdioMode = 'pipe' | 'ignore';

export interface OffLoopSpawnOptions {
  /** Working directory for the child process. */
  cwd?: string;
  /** stdin, stdout and stderr: each a pipe unless 'ignore'. */
  stdio?: readonly [StdioMode, StdioMode, StdioMode];
}

/** A child's output: its chunks, as a ChildProcess stream hands them out. */
export interface SpawnedOutput {
  on(event: 'data', listener: (chunk: Buffer) => void): this;
}

/** What the callers use of a child process. A ChildProcess is one. */
export interface SpawnedChild {
  readonly stdout: SpawnedOutput | null;
  readonly stderr: SpawnedOutput | null;
  readonly pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

/** Output the worker may have sent that this side has not taken yet, before it stops reading. */
export const HIGH_WATER_BYTES = 8 * 1024 * 1024;
/** ...and where it reads again. */
export const LOW_WATER_BYTES = 2 * 1024 * 1024;
/** This side tells the worker what it has taken once per this much. */
const REPORT_EVERY_BYTES = 1024 * 1024;

/**
 * The worker thread's code: plain CommonJS, evaluated as is (no file, so the
 * orchestrator's single-executable build carries it in its own bundle).
 */
export const WORKER_SOURCE = `
'use strict';
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const HIGH_WATER = ${HIGH_WATER_BYTES};
const LOW_WATER = ${LOW_WATER_BYTES};
const children = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const plain = (err) => ({
  message: String((err && err.message) || err),
  code: err && err.code,
  errno: err && err.errno,
  syscall: err && err.syscall,
  path: err && err.path,
});
function relay(id, type, chunk, entry) {
  // A chunk that owns its whole memory is handed over; any other is copied.
  let data = chunk;
  if (data.byteOffset !== 0 || data.byteLength !== data.buffer.byteLength) data = new Uint8Array(chunk);
  entry.unread += data.byteLength;
  try {
    post({ type, id, data }, [data.buffer]);
  } catch {
    post({ type, id, data: new Uint8Array(chunk) });
  }
  if (!entry.paused && entry.unread > HIGH_WATER) {
    entry.paused = true;
    if (entry.child.stdout) entry.child.stdout.pause();
    if (entry.child.stderr) entry.child.stderr.pause();
    post({ type: 'paused', id });
  }
}
function start(m) {
  let child;
  try {
    child = spawn(m.bin, m.args, { cwd: m.cwd, stdio: m.stdio, shell: false, windowsHide: true });
  } catch (err) {
    post({ type: 'error', id: m.id, error: plain(err), final: true });
    return;
  }
  const entry = { child, unread: 0, paused: false };
  children.set(m.id, entry);
  post({ type: 'spawned', id: m.id, pid: child.pid });
  if (child.stdout) child.stdout.on('data', (chunk) => relay(m.id, 'stdout', chunk, entry));
  if (child.stderr) child.stderr.on('data', (chunk) => relay(m.id, 'stderr', chunk, entry));
  child.on('error', (err) => post({ type: 'error', id: m.id, error: plain(err) }));
  child.on('exit', (code, signal) => post({ type: 'exit', id: m.id, code, signal }));
  child.on('close', (code, signal) => {
    children.delete(m.id);
    post({ type: 'close', id: m.id, code, signal });
  });
}
parentPort.on('message', (m) => {
  if (m.type === 'spawn') return start(m);
  const entry = children.get(m.id);
  if (!entry) return;
  if (m.type === 'kill') {
    try {
      entry.child.kill(m.signal);
    } catch {}
  } else if (m.type === 'taken') {
    entry.unread -= m.bytes;
    if (entry.paused && entry.unread <= LOW_WATER) {
      entry.paused = false;
      if (entry.child.stdout) entry.child.stdout.resume();
      if (entry.child.stderr) entry.child.stderr.resume();
    }
  }
});
post({ type: 'ready' });
`;

interface SpawnRequest {
  bin: string;
  args: string[];
  cwd?: string;
  stdio: [StdioMode, StdioMode, StdioMode];
}

interface PlainError {
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

type FromWorker =
  | { type: 'ready' }
  | { type: 'spawned'; id: number; pid?: number }
  | { type: 'stdout' | 'stderr'; id: number; data: Uint8Array }
  | { type: 'paused'; id: number }
  | { type: 'error'; id: number; error: PlainError; final?: boolean }
  | { type: 'exit' | 'close'; id: number; code: number | null; signal: NodeJS.Signals | null };

class RelayedOutput extends EventEmitter implements SpawnedOutput {}

/** A child the worker thread started, as the callers see it. */
class RelayedChild extends EventEmitter implements SpawnedChild {
  pid: number | undefined;
  readonly stdout: RelayedOutput | null;
  readonly stderr: RelayedOutput | null;
  /** Output taken on this side and not yet reported to the worker. */
  taken = 0;
  done = false;
  /** The last kill asked for: kept for a child that ends up started on this loop. */
  killedWith: NodeJS.Signals | number | undefined;
  /** The process, when it was started on this loop instead. */
  direct: ChildProcess | undefined;

  constructor(
    readonly id: number,
    readonly request: SpawnRequest,
    private readonly starter: ProcessStarter,
  ) {
    super();
    this.stdout = request.stdio[1] === 'pipe' ? new RelayedOutput() : null;
    this.stderr = request.stdio[2] === 'pipe' ? new RelayedOutput() : null;
  }

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    return this.starter.kill(this, signal);
  }
}

function errnoFrom(plain: PlainError): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(plain.message);
  if (plain.code !== undefined) err.code = plain.code;
  if (plain.errno !== undefined) err.errno = plain.errno;
  if (plain.syscall !== undefined) err.syscall = plain.syscall;
  if (plain.path !== undefined) err.path = plain.path;
  return err;
}

function startOnLoop(request: SpawnRequest): ChildProcess {
  return spawnOnLoop(request.bin, request.args, { cwd: request.cwd, stdio: request.stdio, shell: false, windowsHide: true });
}

/** Starts child processes on a worker thread of its own (see the file's comment). */
export class ProcessStarter {
  private worker: Worker | undefined;
  /** The worker ran its code: from then on it is trusted with every start. */
  private ready = false;
  /** The worker could not start: every process starts on this loop now. */
  private broken = false;
  private nextId = 1;
  private readonly children = new Map<number, RelayedChild>();
  /** How often a reader fell HIGH_WATER_BYTES behind and the worker stopped reading. */
  pauses = 0;

  constructor(private readonly source: string = WORKER_SOURCE) {}

  /** Where processes start now: on the worker thread, or on this loop after it failed. */
  get mode(): 'worker' | 'loop' {
    return this.broken ? 'loop' : 'worker';
  }

  spawn(bin: string, args: readonly string[], opts: OffLoopSpawnOptions = {}): SpawnedChild {
    const [stdin = 'pipe', stdout = 'pipe', stderr = 'pipe'] = opts.stdio ?? [];
    const request: SpawnRequest = { bin, args: [...args], cwd: opts.cwd, stdio: [stdin, stdout, stderr] };
    const worker = this.broken ? undefined : (this.worker ?? this.startWorker());
    if (!worker) return startOnLoop(request);
    const child = new RelayedChild(this.nextId++, request, this);
    this.children.set(child.id, child);
    if (this.children.size === 1) worker.ref();
    worker.postMessage({ type: 'spawn', id: child.id, ...request });
    return child;
  }

  /** @internal RelayedChild.kill */
  kill(child: RelayedChild, signal: NodeJS.Signals | number): boolean {
    if (child.done) return false;
    if (child.direct) return child.direct.kill(signal);
    child.killedWith = signal;
    this.worker?.postMessage({ type: 'kill', id: child.id, signal });
    return true;
  }

  private startWorker(): Worker | undefined {
    let worker: Worker;
    try {
      worker = new Worker(this.source, { eval: true, env: SHARE_ENV });
    } catch {
      this.broken = true;
      return undefined;
    }
    // Idle, it must not keep the process alive; a running child does (spawn).
    worker.unref();
    worker.on('message', (m: FromWorker) => this.onMessage(m));
    worker.on('error', (err: Error) => this.onWorkerGone(worker, err));
    worker.on('exit', (code: number) => this.onWorkerGone(worker, new Error(`it stopped with code ${code}`)));
    this.worker = worker;
    this.ready = false;
    return worker;
  }

  private onMessage(m: FromWorker): void {
    if (m.type === 'ready') {
      this.ready = true;
      return;
    }
    const child = this.children.get(m.id);
    if (!child) return;
    switch (m.type) {
      case 'spawned':
        child.pid = m.pid;
        return;
      case 'stdout':
      case 'stderr': {
        const chunk = Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength);
        // Reported as taken before the listeners run: it has left the queue
        // whatever they do with it, and a listener that throws must not stop
        // the worker reading for good.
        child.taken += chunk.byteLength;
        if (child.taken >= REPORT_EVERY_BYTES) {
          this.worker?.postMessage({ type: 'taken', id: child.id, bytes: child.taken });
          child.taken = 0;
        }
        (m.type === 'stdout' ? child.stdout : child.stderr)?.emit('data', chunk);
        return;
      }
      case 'paused':
        this.pauses += 1;
        return;
      case 'error':
        if (m.final) this.finish(child);
        child.emit('error', errnoFrom(m.error));
        return;
      case 'exit':
        child.emit('exit', m.code, m.signal);
        return;
      case 'close':
        this.finish(child);
        child.emit('close', m.code, m.signal);
        return;
    }
  }

  private finish(child: RelayedChild): void {
    child.done = true;
    this.children.delete(child.id);
    if (this.children.size === 0) this.worker?.unref();
  }

  private onWorkerGone(worker: Worker, err: Error): void {
    // 'error' is followed by 'exit': the first one does the work.
    if (this.worker !== worker) return;
    this.worker = undefined;
    const children = [...this.children.values()];
    this.children.clear();
    if (!this.ready) {
      // It never ran a thing: what it was given starts here, and so does
      // everything after.
      this.broken = true;
      for (const child of children) this.startHere(child);
      return;
    }
    // It may have started them: starting them again could run an ffmpeg twice.
    // Their callers hear that they failed; the next start gets a new worker.
    const failure: NodeJS.ErrnoException = new Error(`The process starter stopped: ${err.message}`);
    for (const child of children) {
      child.done = true;
      if (child.listenerCount('error') > 0) child.emit('error', failure);
      child.emit('close', null, null);
    }
  }

  private startHere(child: RelayedChild): void {
    if (child.killedWith !== undefined) {
      child.done = true;
      const signal = typeof child.killedWith === 'string' ? child.killedWith : null;
      setImmediate(() => child.emit('close', null, signal));
      return;
    }
    let real: ChildProcess;
    try {
      real = startOnLoop(child.request);
    } catch (err) {
      child.done = true;
      const error = err instanceof Error ? err : new Error(String(err));
      setImmediate(() => {
        if (child.listenerCount('error') > 0) child.emit('error', error);
      });
      return;
    }
    child.direct = real;
    child.pid = real.pid;
    real.stdout?.on('data', (chunk: Buffer) => child.stdout?.emit('data', chunk));
    real.stderr?.on('data', (chunk: Buffer) => child.stderr?.emit('data', chunk));
    real.on('error', (err) => child.emit('error', err));
    real.on('exit', (code, signal) => child.emit('exit', code, signal));
    real.on('close', (code, signal) => {
      child.done = true;
      child.emit('close', code, signal);
    });
  }
}

const shared = new ProcessStarter();

/**
 * `spawn(bin, args)` (argv array, no shell, no console window), started on
 * the worker thread so the backend's loop never waits for the process to be
 * created. Every ffmpeg and ffprobe the orchestrator runs starts here.
 */
export function spawnOffLoop(bin: string, args: readonly string[], opts: OffLoopSpawnOptions = {}): SpawnedChild {
  return shared.spawn(bin, args, opts);
}
