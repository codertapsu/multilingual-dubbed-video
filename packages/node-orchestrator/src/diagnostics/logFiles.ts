/**
 * Log files the app keeps for itself (Phase 7 of
 * docs/plans/production-hardening-2026-11.md), each capped in size:
 *
 * - `logs/engines/<pack>.log`: everything an engine pack writes to stderr,
 *   with its start and exit. Speaker detection answered HTTP 500 after three
 *   hours on 2026-11-21, and its traceback was nowhere: the engine's output was
 *   kept only as a 4 KB tail for start-up failures.
 * - `logs/orchestrator.jsonl`: one JSON object per line (time, level, message,
 *   and the ids that tie lines together: project, run, HTTP request, the
 *   plugin's request), for support bundles and get_diagnostics.
 *
 * Nothing here waits for the disk on the caller's turn (the test reads this
 * source for a synchronous call). These logs were synchronous appends, "a few
 * lines a second at most", until the stall profile of 2026-12-01 named them:
 * one append of llama-server's output held the whole backend for 4.9 s and
 * another for 1.8 s, while two downloads and a render wrote to disk and the
 * computer had 7 % of its memory free (claude-dubber's finding #17). A write
 * now only queues its text. One writer puts every log's queue on disk in
 * order, one file operation at a time, so the logs hold at most one of
 * libuv's four threads however slow the disk is. A queue the disk does not
 * take is capped (MAX_BACKLOG_BYTES), and the file says how much was left
 * out. What is still queued when the process exits is written by
 * logExit.ts; only a native crash loses it, the last moments at most.
 */
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

const MB = 1024 * 1024;

/** Text one log holds while the disk is slow; past it, lines are counted and left out. */
const MAX_BACKLOG_BYTES = 4 * MB;
/** How long a reader of the structured log waits for the queued records before reading the file. */
const RECENT_WAIT_MS = 2_000;

export interface RotatingLogOptions {
  /** The line that says how many bytes were left out while the disk was slow. */
  droppedNote?: (bytes: number, now: Date) => string;
  /** Tests make it small. */
  maxBacklogBytes?: number;
}

const plainDroppedNote = (bytes: number, now: Date): string =>
  `${now.toISOString()} --- ${bytes} bytes of output were left out: the disk did not take them in time\n`;

/** An append-only text file that rolls over to `<name>.1` … when it grows past `maxBytes`. */
export class RotatingLog {
  private backlog: { text: string; bytes: number }[] = [];
  private backlogBytes = 0;
  private dropped = 0;
  /** The file's size, unknown until the writer first comes to this log. */
  private size: number | undefined;

  constructor(
    readonly file: string,
    private readonly maxBytes = 5 * MB,
    private readonly keep = 2,
    private readonly options: RotatingLogOptions = {},
  ) {}

  /** Queues `text`: it reaches the file shortly, in order, and the caller never waits for the disk. */
  write(text: string): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    if (this.backlogBytes > 0 && this.backlogBytes + bytes > (this.options.maxBacklogBytes ?? MAX_BACKLOG_BYTES)) {
      this.dropped += bytes;
      return;
    }
    if (this.dropped > 0) {
      this.queue(this.droppedNote());
      this.dropped = 0;
    }
    this.queue(text, bytes);
    wake(this);
  }

  get hasQueued(): boolean {
    return this.backlog.length > 0;
  }

  /**
   * The writer's turn for this log: one batch of its queue, as much as the
   * file takes before its cap. Never throws: a log that cannot be written
   * must never break the work it describes.
   */
  async writeSome(): Promise<void> {
    if (this.backlog.length === 0) return;
    if (this.size === undefined) {
      await fsp.mkdir(path.dirname(this.file), { recursive: true }).catch(() => undefined);
      this.size = await sizeOf(this.file);
    }
    // Roll over BEFORE a write that would pass the cap: the newest lines
    // always stay in the file itself.
    const first = this.backlog[0];
    if (first && this.size > 0 && this.size + first.bytes > this.maxBytes) await this.rotate();
    // Taken meanwhile: the process is exiting (logExit.ts).
    if (this.backlog.length === 0) return;
    const batch = this.take(this.maxBytes - (this.size ?? 0));
    try {
      await fsp.appendFile(this.file, batch.text, 'utf8');
      this.size = (this.size ?? 0) + batch.bytes;
    } catch {
      /* lost, as a failed append always lost them */
    }
  }

  /** Everything queued, taken off the queue (for the synchronous write at exit). */
  takeAll(): string {
    const text = this.take(Number.POSITIVE_INFINITY).text;
    if (this.dropped === 0) return text;
    const note = this.droppedNote();
    this.dropped = 0;
    return text + note;
  }

  private queue(text: string, bytes = Buffer.byteLength(text)): void {
    this.backlog.push({ text, bytes });
    this.backlogBytes += bytes;
  }

  private droppedNote(): string {
    return (this.options.droppedNote ?? plainDroppedNote)(this.dropped, new Date());
  }

  /** The oldest queued text, as much as fits in `room` bytes (one piece at least), taken off the queue. */
  private take(room: number): { text: string; bytes: number } {
    let n = 0;
    let bytes = 0;
    for (const piece of this.backlog) {
      if (n > 0 && bytes + piece.bytes > room) break;
      bytes += piece.bytes;
      n += 1;
    }
    const text = this.backlog
      .splice(0, n)
      .map((p) => p.text)
      .join('');
    this.backlogBytes -= bytes;
    return { text, bytes };
  }

  private async rotate(): Promise<void> {
    for (let i = this.keep - 1; i >= 1; i--) await renameQuiet(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    await renameQuiet(this.file, `${this.file}.1`);
    await fsp.rm(`${this.file}.${this.keep + 1}`, { force: true }).catch(() => undefined);
    // A rename that failed keeps the big file: appending to it beats losing lines.
    this.size = await sizeOf(this.file);
  }
}

/** Logs with text queued, in the order they first queued it. */
const queued = new Set<RotatingLog>();
/** The one writer, while it runs. */
let writer: Promise<void> | undefined;

function wake(log: RotatingLog): void {
  queued.add(log);
  writer ??= writeQueued();
}

/** Each queued log in turn, one batch each, until nothing is queued: one file operation at a time. */
async function writeQueued(): Promise<void> {
  try {
    while (queued.size > 0) {
      for (const log of [...queued]) {
        await log.writeSome();
        if (!log.hasQueued) queued.delete(log);
      }
    }
  } catch {
    /* writeSome never throws; the next write wakes the writer again */
  } finally {
    writer = undefined;
  }
}

/**
 * Resolves once every log has written what it held, or after `timeoutMs`
 * (readers of a log, the close, tests).
 */
export async function logsWritten(timeoutMs?: number): Promise<void> {
  const idle = (async () => {
    while (writer) await writer;
  })();
  if (timeoutMs === undefined) return idle;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    idle,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** Every log's queued text, taken off its queue: the process is exiting, and logExit.ts writes it. */
export function takeQueuedText(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const log of queued) {
    const text = log.takeAll();
    if (text) out.push({ file: log.file, text });
  }
  queued.clear();
  return out;
}

/** A file's size, 0 when it does not exist. */
async function sizeOf(file: string): Promise<number> {
  return fsp.stat(file).then(
    (s) => s.size,
    () => 0,
  );
}

async function renameQuiet(from: string, to: string): Promise<void> {
  await fsp.rename(from, to).catch(() => undefined);
}

/** The last `maxBytes` of a file (from a line start when it can), '' when absent. */
export async function tailFile(file: string, maxBytes = 64 * 1024): Promise<string> {
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(file, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, size - length);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    if (length < size) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Where an engine pack's output goes. */
export function engineLogFile(logsDir: string, packId: string): string {
  return path.join(logsDir, 'engines', `${packId.replace(/[^a-z0-9._-]/gi, '_')}.log`);
}

/** Each line of a chunk of engine output, stamped with the time it arrived. */
export function stampLines(chunk: string, now = new Date()): string {
  const at = now.toISOString();
  return chunk
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .map((l) => `${at} ${l}\n`)
    .join('');
}

/** A line of the structured log. */
export interface LogRecord {
  level: 'info' | 'warn' | 'error';
  msg: string;
  projectId?: string;
  runId?: string;
  requestId?: string;
  /** The plugin's id for the tool call that caused it (X-Request-Id). */
  mcpRequestId?: string;
  [key: string]: unknown;
}

/** `logs/orchestrator.jsonl`: one JSON record per line, 5 files of 20 MB at most. */
export class StructuredLog {
  private readonly out: RotatingLog;

  constructor(logsDir: string, maxBytes = 20 * MB) {
    this.out = new RotatingLog(path.join(logsDir, 'orchestrator.jsonl'), maxBytes, 4, {
      droppedNote: (bytes, now) =>
        `${JSON.stringify({ t: now.toISOString(), level: 'warn', msg: `[log] ${bytes} bytes of records were left out: the disk did not take them in time`, event: 'log' })}\n`,
    });
  }

  get file(): string {
    return this.out.file;
  }

  write(record: LogRecord, now = new Date()): void {
    let line: string;
    try {
      line = JSON.stringify({ t: now.toISOString(), ...record });
    } catch {
      line = JSON.stringify({ t: now.toISOString(), level: record.level, msg: record.msg });
    }
    this.out.write(`${line}\n`);
  }

  /** The most recent records, newest last (for diagnostics), once the queued ones are in the file. */
  async recent(maxBytes = 256 * 1024): Promise<LogRecord[]> {
    await logsWritten(RECENT_WAIT_MS);
    return (await tailFile(this.out.file, maxBytes)).split('\n').flatMap((l) => {
      if (!l.trim()) return [];
      try {
        return [JSON.parse(l) as LogRecord];
      } catch {
        return [];
      }
    });
  }
}
