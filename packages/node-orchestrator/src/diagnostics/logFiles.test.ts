import { inflateRawSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { flushLogsAtExit } from './logExit.js';
import { RotatingLog, StructuredLog, engineLogFile, logsWritten, stampLines, tailFile } from './logFiles.js';
import { buildZip } from './zip.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vd-logs-'));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await logsWritten();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('log files', () => {
  it('rolls a log over when it grows past its cap, keeping the newest lines', async () => {
    const file = path.join(tmp(), 'engines', 'x.log');
    const log = new RotatingLog(file, 100, 2);
    for (let i = 0; i < 12; i++) log.write(`line ${String(i).padStart(2, '0')} xxxxxxxx\n`);
    await logsWritten();
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('line 11');
    expect(readFileSync(file, 'utf8').length).toBeLessThanOrEqual(100);
    expect(existsSync(`${file}.3`)).toBe(false);
  });

  it('never waits for the disk on the caller\'s turn: a write only queues its text', async () => {
    // 2026-12-01 (finding #17): one synchronous append of llama-server's
    // output held the whole backend 4.9 s while downloads and a render wrote.
    for (const name of ['logFiles.ts', 'diagnosticsService.ts']) {
      const source = readFileSync(path.join(import.meta.dirname, name), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
      expect(source, name).not.toMatch(/\b\w+Sync\(/);
    }
    const file = path.join(tmp(), 'engines', 'llama-cpp-cuda.log');
    const log = new RotatingLog(file);
    log.write('slot launch_slot_: id 0 | task 1\n');
    log.write('prompt eval time = 812.30 ms\n');
    expect(existsSync(file)).toBe(false);
    await logsWritten();
    expect(readFileSync(file, 'utf8')).toBe('slot launch_slot_: id 0 | task 1\nprompt eval time = 812.30 ms\n');
  });

  it('keeps what waits for a slow disk under a cap, and says in the file how much it left out', async () => {
    const file = path.join(tmp(), 'z.log');
    const log = new RotatingLog(file, 5 * 1024 * 1024, 2, { maxBacklogBytes: 40, droppedNote: (bytes) => `[${bytes} left out]\n` });
    // All on one turn: the writer has not come yet, so the queue fills.
    for (let i = 0; i < 10; i++) log.write(`line ${String(i).padStart(2, '0')} xxxxxxxxxxx\n`);
    await logsWritten();
    log.write('after\n');
    await logsWritten();
    expect(readFileSync(file, 'utf8')).toBe('line 00 xxxxxxxxxxx\nline 01 xxxxxxxxxxx\n[160 left out]\nafter\n');
  });

  it('writes what is still queued when the process exits, once', async () => {
    const file = path.join(tmp(), 'later', 'exit.log');
    const log = new RotatingLog(file);
    log.write('last words\n');
    flushLogsAtExit();
    expect(readFileSync(file, 'utf8')).toBe('last words\n');
    await logsWritten();
    expect(readFileSync(file, 'utf8')).toBe('last words\n');
  });

  it('writes several logs in turn, each in its own order', async () => {
    const dir = tmp();
    const a = new RotatingLog(path.join(dir, 'a.log'));
    const b = new StructuredLog(dir);
    for (let i = 0; i < 50; i++) {
      a.write(`a${i}\n`);
      b.write({ level: 'info', msg: `b${i}` });
    }
    await logsWritten();
    expect(readFileSync(path.join(dir, 'a.log'), 'utf8')).toBe(Array.from({ length: 50 }, (_, i) => `a${i}\n`).join(''));
    expect((await b.recent()).map((r) => r.msg)).toEqual(Array.from({ length: 50 }, (_, i) => `b${i}`));
  });

  it('reads the tail from a line start, and stamps engine output per line', async () => {
    const file = path.join(tmp(), 'a.log');
    writeFileSync(file, 'first line\nsecond line\nthird line\n');
    expect(await tailFile(file, 16)).toBe('third line\n');
    expect(await tailFile(path.join(tmp(), 'none.log'))).toBe('');
    expect(stampLines('Traceback\r\n  File "x"\n', new Date('2026-11-21T04:51:00Z'))).toBe(
      '2026-11-21T04:51:00.000Z Traceback\n2026-11-21T04:51:00.000Z   File "x"\n',
    );
    expect(engineLogFile('/l', 'diarization-sherpa')).toBe(path.join('/l', 'engines', 'diarization-sherpa.log'));
  });

  it('keeps structured records one per line and reads the recent ones back', async () => {
    const log = new StructuredLog(tmp());
    log.write({ level: 'warn', msg: 'GPU busy', projectId: 'p1' }, new Date('2026-11-21T00:00:00Z'));
    log.write({ level: 'info', msg: 'step done', projectId: 'p1', step: 'stt' });
    // Read back at once: the reader waits for the records still queued.
    const recent = await log.recent();
    expect(recent).toHaveLength(2);
    expect(recent[0]).toMatchObject({ t: '2026-11-21T00:00:00.000Z', level: 'warn', projectId: 'p1' });
  });

  it('writes a zip whose entries read back', () => {
    const zip = buildZip([
      { name: 'logs/a.txt', data: 'hello '.repeat(200) },
      { name: 'info.json', data: Buffer.from('{}') },
    ]);
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBe(2);
    // First entry: deflated, and it inflates to what went in.
    const method = zip.readUInt16LE(8);
    const compressed = zip.readUInt32LE(18);
    const nameLen = zip.readUInt16LE(26);
    const body = zip.subarray(30 + nameLen, 30 + nameLen + compressed);
    expect(method).toBe(8);
    expect(inflateRawSync(body).toString()).toBe('hello '.repeat(200));
  });
});
