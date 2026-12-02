/**
 * Safe process execution for FFmpeg / ffprobe.
 *
 * Hard rules enforced here:
 *  - We NEVER build a shell command string. Everything is spawned with an
 *    argv array (`spawnOffLoop(bin, args)`), so untrusted paths/text can never
 *    be interpreted by a shell. `shell` is always false.
 *  - Nothing is spawned on the event loop: process creation is synchronous on
 *    Windows, and Defender's scan of the 168 MB ffmpeg.exe inside it froze the
 *    backend 4.6 s (offLoopSpawn.ts).
 *  - Binaries are resolved from FFMPEG_PATH / FFPROBE_PATH env vars, falling
 *    back to "ffmpeg"/"ffprobe" on PATH.
 *  - ENOENT (binary not found) is surfaced as a typed AppError.
 */

import { accessSync, closeSync, constants as fsConstants, openSync, promises as fsp, readSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import {
  AppErrorException,
  toAppError,
  type AppError,
  type ErrorCode,
} from '@videodubber/shared';
import { mapWithConcurrency } from './concurrency.js';
import { spawnOffLoop } from './offLoopSpawn.js';

/** Callback invoked for every stderr/stdout line while a process runs. */
export type LogCallback = (line: string) => void;

/** Options shared by runFfmpeg / runFfprobe. */
export interface RunOptions {
  /** Streamed line-by-line as the process emits stderr (ffmpeg progress) / stdout. */
  onLog?: LogCallback;
  /** Abort the running process (maps to a CANCELLED AppError). */
  signal?: AbortSignal;
  /** Hard timeout in ms. If exceeded the process is killed -> WORKER_TIMEOUT. */
  timeoutMs?: number;
  /** Working directory for the child process. */
  cwd?: string;
}

/** Result of a finished process. */
export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const DOCS_REF = 'docs/TROUBLESHOOTING.md#ffmpeg';

/** Resolve the ffmpeg binary path (env override -> PATH lookup). */
export function resolveFfmpegBinary(): string {
  return process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

/** Resolve the ffprobe binary path (env override -> PATH lookup). */
export function resolveFfprobeBinary(): string {
  return process.env.FFPROBE_PATH?.trim() || 'ffprobe';
}

/** Convenience bundle for the orchestrator's /workers/health. */
export function resolveBinaries(): { ffmpeg: string; ffprobe: string } {
  return { ffmpeg: resolveFfmpegBinary(), ffprobe: resolveFfprobeBinary() };
}

/**
 * Split a chunk of process output into complete lines, keeping any trailing
 * partial line in `carry` for the next chunk. Returns [lines, newCarry].
 */
function splitLines(carry: string, chunk: string): [string[], string] {
  const combined = carry + chunk;
  const parts = combined.split(/\r?\n|\r/);
  // The last element is an incomplete line (no terminator yet).
  const remainder = parts.pop() ?? '';
  return [parts, remainder];
}

/**
 * Core spawn helper. Always argv-array based. `notFoundCode` lets the caller
 * map ENOENT to FFMPEG_NOT_FOUND vs FFPROBE_NOT_FOUND.
 */
function run(
  bin: string,
  args: string[],
  notFoundCode: ErrorCode,
  opts: RunOptions = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(
        new AppErrorException({
          code: 'CANCELLED',
          message: 'Operation was cancelled before it started.',
        }),
      );
      return;
    }

    // Started on the process starter's own thread, with shell:false (args are
    // passed verbatim, no shell parsing) and windowsHide: the orchestrator
    // itself is spawned with CREATE_NO_WINDOW, so it has NO console; every
    // console-subsystem child (ffmpeg/ffprobe) it spawns without that flag gets
    // a brand-new black CMD window that steals focus — one per
    // probe/extract/mix/render, a dozen-plus per dub.
    const child = spawnOffLoop(bin, args, { cwd: opts.cwd });

    let stdout = '';
    let stderr = '';
    let stdoutCarry = '';
    let stderrCarry = '';
    let timedOut = false;
    let settled = false;

    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, opts.timeoutMs);
    }

    const onAbort = () => {
      child.kill('SIGKILL');
    };
    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString('utf8');
      stdout += text;
      if (opts.onLog) {
        const [lines, carry] = splitLines(stdoutCarry, text);
        stdoutCarry = carry;
        for (const line of lines) opts.onLog(line);
      }
    });

    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString('utf8');
      stderr += text;
      // ffmpeg writes ALL progress to stderr, so this is the primary log feed.
      if (opts.onLog) {
        const [lines, carry] = splitLines(stderrCarry, text);
        stderrCarry = carry;
        for (const line of lines) opts.onLog(line);
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === 'ENOENT') {
        reject(
          new AppErrorException({
            code: notFoundCode,
            message: `Could not find the "${bin}" binary on this system.`,
            cause: err.message,
            remediation:
              notFoundCode === 'FFMPEG_NOT_FOUND'
                ? 'Install FFmpeg and ensure it is on your PATH, or set the FFMPEG_PATH environment variable to the ffmpeg binary.'
                : 'Install FFmpeg (which ships ffprobe) and ensure it is on your PATH, or set the FFPROBE_PATH environment variable to the ffprobe binary.',
            docsRef: DOCS_REF,
          }),
        );
        return;
      }
      reject(
        new AppErrorException({
          code: 'UNKNOWN',
          message: `Failed to start "${bin}": ${err.message}`,
          cause: err.message,
          docsRef: DOCS_REF,
        }),
      );
    });

    child.on('close', (code, killSignal) => {
      if (settled) return;
      settled = true;
      cleanup();

      // Flush any trailing partial lines to the log callback.
      if (opts.onLog) {
        if (stdoutCarry) opts.onLog(stdoutCarry);
        if (stderrCarry) opts.onLog(stderrCarry);
      }

      if (timedOut) {
        reject(
          new AppErrorException({
            code: 'WORKER_TIMEOUT',
            message: `"${bin}" timed out after ${opts.timeoutMs}ms.`,
            docsRef: DOCS_REF,
          }),
        );
        return;
      }

      if (opts.signal?.aborted || killSignal === 'SIGKILL') {
        reject(
          new AppErrorException({
            code: 'CANCELLED',
            message: `"${bin}" was cancelled.`,
          }),
        );
        return;
      }

      const exitCode = code ?? -1;
      if (exitCode !== 0) {
        reject(
          new AppErrorException({
            code: 'UNKNOWN',
            message: `"${bin}" exited with code ${exitCode}.`,
            // Include the tail of stderr — that's where ffmpeg reports the real error.
            cause: tail(stderr, 4000),
            docsRef: DOCS_REF,
          }),
        );
        return;
      }

      resolve({ stdout, stderr, exitCode });
    });
  });
}

/** Keep only the last `n` characters of a string (for trimming long stderr). */
function tail(s: string, n: number): string {
  return s.length > n ? s.slice(s.length - n) : s;
}

/**
 * True when the file opens with a WAV header (`RIFF` or `RF64`, then `WAVE`).
 * Unreadable or short files are not WAVs. Synchronous: the runners use
 * {@link opensAsWavAsync} through {@link forceWavInputsAsync}.
 */
export function opensAsWav(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const head = Buffer.alloc(12);
    if (readSync(fd, head, 0, 12, 0) < 12) return false;
    const riff = head.toString('latin1', 0, 4);
    return (riff === 'RIFF' || riff === 'RF64') && head.toString('latin1', 8, 12) === 'WAVE';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Put `-f wav` before every `-i` whose file is a WAV, unless that input
 * already names its format. Pure (the header check is passed in).
 *
 * ffmpeg 9.0.2's MPEG-TS probe can outscore the WAV probe: PCM that holds the
 * byte 0x47 at a transport packet's spacing (a steady tone can, a jingle or a
 * test sine) is then read as a broken transport stream, and the step fails or
 * reads garbage (ffmpeg-skill #518). Every WAV this app reads is one it wrote
 * or converted, so naming the format costs nothing and removes the guess.
 */
export function forceWavInputs(args: readonly string[], isWav: (file: string) => boolean): string[] {
  const out: string[] = [];
  // Where the options of the input being read start: they run up to its -i.
  let optionsFrom = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const file = args[i + 1];
    if (arg === '-i' && file !== undefined) {
      if (!out.slice(optionsFrom).includes('-f') && isWav(file)) out.push('-f', 'wav');
      out.push(arg, file);
      i++;
      optionsFrom = out.length;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** {@link opensAsWav} off the event loop. */
export async function opensAsWavAsync(file: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    handle = await fsp.open(file, 'r');
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    if (bytesRead < 12) return false;
    const riff = head.toString('latin1', 0, 4);
    return (riff === 'RIFF' || riff === 'RF64') && head.toString('latin1', 8, 12) === 'WAVE';
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * {@link forceWavInputs} with every header read off the event loop, a few at
 * a time. The voice timeline's mixes take 600-800 clips between them, and
 * each `-i` used to be opened and read synchronously: with the projects on
 * a hard disk the whole backend froze for seconds at the start of every mix
 * (3.6 s at 12:01 and 9.8 s at 11:51 on 2026-11-29, on 0.23.3, after its
 * accessSync loop was gone).
 */
export async function forceWavInputsAsync(args: readonly string[]): Promise<string[]> {
  const inputs = [...new Set(args.flatMap((arg, i) => (arg === '-i' && args[i + 1] !== undefined ? [args[i + 1]!] : [])))];
  const wav = new Set<string>();
  await mapWithConcurrency(inputs, INPUT_CHECK_CONCURRENCY, async (file) => {
    if (await opensAsWavAsync(file)) wav.add(file);
  });
  return forceWavInputs(args, (file) => wav.has(file));
}

/**
 * The threads an ffmpeg run may use now, as the orchestrator's processor
 * allocator says (system/cpuAllocator.ts there); undefined: ffmpeg's own
 * choice, every core. The media worker runs inside the orchestrator, so the
 * orchestrator sets it once (setFfmpegThreadLimit).
 */
let ffmpegThreadLimit: (() => number | undefined) | undefined;

/** Set (or, with undefined, clear) what caps the threads of every ffmpeg run from now on. */
export function setFfmpegThreadLimit(limit: (() => number | undefined) | undefined): void {
  ffmpegThreadLimit = limit;
}

/**
 * ffmpeg's arguments with its threads capped at `n`: the filter graphs (a
 * render's scaling and subtitles, a mix's graph), each input's decoder, and
 * the encoder of the output, the last argument. An uncapped render took every
 * core beside TranslateGemma 27B, partly on the processor, and slowed it to
 * under a token a second (2026-11-24). Arguments that choose their own threads
 * are kept, and a command with no input (`-filters`) is left alone. Pure.
 */
export function withThreadLimit(args: readonly string[], n: number): string[] {
  if (!args.includes('-i') || args.some((a) => a === '-threads' || a === '-filter_threads' || a === '-filter_complex_threads')) return [...args];
  const threads = String(Math.max(1, Math.floor(n)));
  const out = ['-filter_threads', threads, '-filter_complex_threads', threads];
  for (const arg of args) {
    if (arg === '-i') out.push('-threads', threads);
    out.push(arg);
  }
  const last = out[out.length - 1]!;
  if (last === '-' || !last.startsWith('-')) out.splice(out.length - 1, 0, '-threads', threads);
  return out;
}

/** Run ffmpeg with an argv array. ENOENT -> FFMPEG_NOT_FOUND. */
export async function runFfmpeg(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const withWav = await forceWavInputsAsync(args);
  const limit = ffmpegThreadLimit?.();
  return run(resolveFfmpegBinary(), limit !== undefined && limit > 0 ? withThreadLimit(withWav, limit) : withWav, 'FFMPEG_NOT_FOUND', opts);
}

/** Run ffprobe with an argv array. ENOENT -> FFPROBE_NOT_FOUND. */
export async function runFfprobe(args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return run(resolveFfprobeBinary(), await forceWavInputsAsync(args), 'FFPROBE_NOT_FOUND', opts);
}

/** The error for an input that does not exist or cannot be read. */
function unreadableInput(inputPath: string, err: unknown): AppErrorException {
  return new AppErrorException({
    code: 'UNSUPPORTED_MEDIA',
    message: `Input file does not exist or is not readable: ${inputPath}`,
    cause: err instanceof Error ? err.message : String(err),
    remediation: 'Verify the file path is correct and that you have read permission.',
    docsRef: DOCS_REF,
  });
}

/**
 * Validate that an input file exists and is readable.
 * Throws an AppError (UNSUPPORTED_MEDIA) if not.
 *
 * Synchronous: this module runs inside the orchestrator, so on a busy hard
 * disk each call holds the whole backend. Where it can wait, use
 * {@link assertInputReadableAsync}, and {@link assertInputsReadable} for many.
 */
export function assertInputReadable(inputPath: string): void {
  const abs = resolvePath(inputPath);
  try {
    accessSync(abs, fsConstants.R_OK);
  } catch (err) {
    throw unreadableInput(inputPath, err);
  }
}

/** {@link assertInputReadable} off the event loop. */
export async function assertInputReadableAsync(inputPath: string): Promise<void> {
  try {
    await fsp.access(resolvePath(inputPath), fsConstants.R_OK);
  } catch (err) {
    throw unreadableInput(inputPath, err);
  }
}

/** Files checked at once by {@link assertInputsReadable}. */
const INPUT_CHECK_CONCURRENCY = 16;

/**
 * Every one of `inputPaths` exists and is readable, checked off the event
 * loop, a few at a time. The voice timeline checked its 600-800 clips one
 * accessSync after another in a single turn: on the user's hard disk, with
 * its file cache squeezed by a 16 GB model, that froze the whole backend for
 * 2.7-8.5 s at the start of every re-render's mix (2026-11-29).
 */
export async function assertInputsReadable(inputPaths: readonly string[]): Promise<void> {
  await mapWithConcurrency(inputPaths, INPUT_CHECK_CONCURRENCY, (p) => assertInputReadableAsync(p));
}

/** The error for an output folder that is missing or not writable. */
function unwritableOutput(parent: string, err: unknown): AppErrorException {
  return new AppErrorException({
    code: 'OUTPUT_NOT_WRITABLE',
    message: `Output directory is not writable: ${parent}`,
    cause: err instanceof Error ? err.message : String(err),
    remediation: 'Ensure the destination folder exists and your user can write to it.',
    docsRef: 'docs/TROUBLESHOOTING.md#output',
  });
}

/**
 * Validate that an output path's parent directory exists and is writable.
 * Throws OUTPUT_NOT_WRITABLE otherwise. (We do not create the directory here;
 * the orchestrator owns workspace creation.) Synchronous: where it can wait,
 * use {@link assertOutputWritableAsync}.
 */
export function assertOutputWritable(outputPath: string): void {
  const parent = dirname(resolvePath(outputPath));
  try {
    accessSync(parent, fsConstants.W_OK);
  } catch (err) {
    throw unwritableOutput(parent, err);
  }
}

/** {@link assertOutputWritable} off the event loop. */
export async function assertOutputWritableAsync(outputPath: string): Promise<void> {
  const parent = dirname(resolvePath(outputPath));
  try {
    await fsp.access(parent, fsConstants.W_OK);
  } catch (err) {
    throw unwritableOutput(parent, err);
  }
}

/**
 * Cache of the set of available libavfilter names, keyed by the resolved ffmpeg
 * binary (so changing FFMPEG_PATH re-queries). `ffmpeg -filters` is parsed for
 * the name column. A failed listing answers with an empty set (callers treat
 * "unknown" as "not available" and surface FFMPEG_NOT_FOUND/FFMPEG_FILTER_MISSING)
 * but is NOT kept: the next call lists again.
 */
const _filtersByBinary = new Map<string, Promise<Set<string>>>();

/**
 * Parse the name column out of `ffmpeg -filters` output. Pure (testable).
 * Rows look like: " T.. subtitles         V->V       <description>"
 * (3-char flag column, name, in->out signature, description).
 */
export function parseFfmpegFilters(stdout: string): Set<string> {
  const names = new Set<string>();
  // The flag column width varies across ffmpeg builds ("...", "T..", " .." etc.),
  // so don't anchor on it. Instead key off the "in->out" signature token (e.g.
  // "V->V", "N->A", "|->A"): the filter NAME is the token immediately before it.
  const SIGNATURE = /^[a-zA-Z|.]+->[a-zA-Z|.]+$/;
  for (const line of stdout.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    const sigIdx = tokens.findIndex((t) => SIGNATURE.test(t));
    if (sigIdx >= 1) {
      const name = tokens[sigIdx - 1];
      if (name && /^[A-Za-z0-9_]+$/.test(name)) names.add(name);
    }
  }
  return names;
}

/**
 * List the libavfilter filter names this ffmpeg build provides (cached).
 *
 * The list is shared by every caller for the life of the process, so it runs
 * WITHOUT any caller's cancel signal, and a failed listing is not remembered:
 * a render cancelled during this ~0.1 s call used to cache an EMPTY set, and
 * every later burned-in render then failed with FFMPEG_FILTER_MISSING until
 * the app restarted. (`_opts` is kept for callers that pass one.)
 */
export async function listFfmpegFilters(_opts: RunOptions = {}): Promise<Set<string>> {
  const bin = resolveFfmpegBinary();
  let cached = _filtersByBinary.get(bin);
  if (!cached) {
    cached = runFfmpeg(['-hide_banner', '-filters'], { timeoutMs: 10_000 })
      .then((r) => parseFfmpegFilters(r.stdout))
      .catch(() => {
        _filtersByBinary.delete(bin);
        return new Set<string>();
      });
    _filtersByBinary.set(bin, cached);
  }
  return cached;
}

/** True if this ffmpeg build exposes the named libavfilter filter. */
export async function ffmpegHasFilter(name: string, opts: RunOptions = {}): Promise<boolean> {
  return (await listFfmpegFilters(opts)).has(name);
}

/** Parse encoder names out of `ffmpeg -encoders`. Pure (testable). */
export function parseFfmpegEncoders(stdout: string): Set<string> {
  const names = new Set<string>();
  // Rows: " V..... libx264   H.264 ...". The flag column is 6 chars starting
  // with the media type; the encoder NAME is the second whitespace token.
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*[VAS][.A-Z]{5}\s+([A-Za-z0-9_]+)\s/.exec(line);
    if (m?.[1]) names.add(m[1]);
  }
  return names;
}

const _encodersByBinary = new Map<string, Promise<Set<string>>>();

/** List the encoder names this ffmpeg build provides (cached; same rules as {@link listFfmpegFilters}). */
export async function listFfmpegEncoders(_opts: RunOptions = {}): Promise<Set<string>> {
  const bin = resolveFfmpegBinary();
  let cached = _encodersByBinary.get(bin);
  if (!cached) {
    cached = runFfmpeg(['-hide_banner', '-encoders'], { timeoutMs: 10_000 })
      .then((r) => parseFfmpegEncoders(r.stdout))
      .catch(() => {
        _encodersByBinary.delete(bin);
        return new Set<string>();
      });
    _encodersByBinary.set(bin, cached);
  }
  return cached;
}

/** True if this ffmpeg build exposes the named encoder. */
export async function ffmpegHasEncoder(name: string, opts: RunOptions = {}): Promise<boolean> {
  return (await listFfmpegEncoders(opts)).has(name);
}

/** Probe whether a binary is runnable (used by /workers/health). */
export async function checkBinaryAvailable(
  kind: 'ffmpeg' | 'ffprobe',
): Promise<{ available: boolean; detail?: string }> {
  const bin = kind === 'ffmpeg' ? resolveFfmpegBinary() : resolveFfprobeBinary();
  try {
    const result =
      kind === 'ffmpeg'
        ? await runFfmpeg(['-version'], { timeoutMs: 10_000 })
        : await runFfprobe(['-version'], { timeoutMs: 10_000 });
    // First line of -version output, e.g. "ffmpeg version 6.1.1 ...".
    const detail = result.stdout.split(/\r?\n/, 1)[0]?.trim() || `${bin} available`;
    return { available: true, detail };
  } catch (err) {
    // toAppError is the documented normalizer in @videodubber/shared; it
    // unwraps AppErrorException and wraps anything else into an AppError.
    const detail = toAppError(err).message;
    return { available: false, detail };
  }
}

/** Re-export so callers can build their own AppError without importing shared twice. */
export type { AppError };
