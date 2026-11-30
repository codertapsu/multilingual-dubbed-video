import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertInputsReadable, forceWavInputs, forceWavInputsAsync, opensAsWav, opensAsWavAsync, withThreadLimit } from './exec.js';

describe('assertInputsReadable', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-inputs-'));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function clips(n: number): Promise<string[]> {
    const paths = Array.from({ length: n }, (_, i) => path.join(dir, `segment_${String(i).padStart(4, '0')}.wav`));
    await Promise.all(paths.map((p) => fsp.writeFile(p, 'RIFF')));
    return paths;
  }

  it('checks every clip of a part without holding the event loop', async () => {
    // One accessSync per clip, 600-800 in one turn, froze the whole backend for
    // seconds at the start of every re-render's mix (2026-11-29).
    const paths = await clips(600);
    let turned = false;
    const check = assertInputsReadable(paths);
    setImmediate(() => {
      turned = true;
    });
    await check;
    expect(turned).toBe(true);
  });

  it('names the clip that is missing, as UNSUPPORTED_MEDIA', async () => {
    const paths = await clips(20);
    const missing = path.join(dir, 'segment_9999.wav');
    await expect(assertInputsReadable([...paths, missing])).rejects.toMatchObject({
      code: 'UNSUPPORTED_MEDIA',
      message: expect.stringContaining('segment_9999.wav'),
    });
  });
});

describe('forceWavInputs', () => {
  const wavs = new Set(['a.wav', 'b.wav']);
  const isWav = (f: string): boolean => wavs.has(f);

  it('names the format of every WAV input, and nothing else', () => {
    expect(forceWavInputs(['-y', '-i', 'a.wav', '-i', 'video.mp4', '-i', 'b.wav', '-c', 'copy', 'out.mp4'], isWav)).toEqual([
      '-y', '-f', 'wav', '-i', 'a.wav', '-i', 'video.mp4', '-f', 'wav', '-i', 'b.wav', '-c', 'copy', 'out.mp4',
    ]);
  });

  it('keeps the input options in front of -f and leaves an input that names its format alone', () => {
    expect(forceWavInputs(['-ss', '1', '-i', 'a.wav', '-f', 'lavfi', '-i', 'anullsrc', '-f', 's16le', '-i', 'b.wav'], isWav)).toEqual([
      '-ss', '1', '-f', 'wav', '-i', 'a.wav', '-f', 'lavfi', '-i', 'anullsrc', '-f', 's16le', '-i', 'b.wav',
    ]);
  });

  it('does not take an output -f for an input one', () => {
    // `-f wav out.wav` names the OUTPUT's format; the next input still needs its own.
    expect(forceWavInputs(['-i', 'a.wav', '-f', 'wav', 'out.wav'], isWav)).toEqual(['-f', 'wav', '-i', 'a.wav', '-f', 'wav', 'out.wav']);
  });

  it('copes with a trailing -i and leaves argument lists without inputs as they are', () => {
    expect(forceWavInputs(['-version'], isWav)).toEqual(['-version']);
    expect(forceWavInputs(['-i'], isWav)).toEqual(['-i']);
  });
});

describe('opensAsWav', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-wavhead-'));
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const header = (riff: string, kind: string): Buffer =>
    Buffer.concat([Buffer.from(riff, 'latin1'), Buffer.alloc(4), Buffer.from(kind, 'latin1'), Buffer.alloc(32)]);

  it('recognises RIFF and RF64 WAVE files, whatever their name', async () => {
    await fsp.writeFile(path.join(dir, 'tone.wav'), header('RIFF', 'WAVE'));
    await fsp.writeFile(path.join(dir, 'long.data'), header('RF64', 'WAVE'));
    expect(opensAsWav(path.join(dir, 'tone.wav'))).toBe(true);
    expect(opensAsWav(path.join(dir, 'long.data'))).toBe(true);
  });

  it('says no for other files, short files and missing ones', async () => {
    await fsp.writeFile(path.join(dir, 'avi.wav'), header('RIFF', 'AVI '));
    await fsp.writeFile(path.join(dir, 'ts.wav'), Buffer.alloc(376, 0x47));
    await fsp.writeFile(path.join(dir, 'short.wav'), Buffer.from('RIFF'));
    expect(opensAsWav(path.join(dir, 'avi.wav'))).toBe(false);
    expect(opensAsWav(path.join(dir, 'ts.wav'))).toBe(false);
    expect(opensAsWav(path.join(dir, 'short.wav'))).toBe(false);
    expect(opensAsWav(path.join(dir, 'missing.wav'))).toBe(false);
  });

  it('reads the same headers off the event loop', async () => {
    await fsp.writeFile(path.join(dir, 'tone.wav'), header('RIFF', 'WAVE'));
    await fsp.writeFile(path.join(dir, 'avi.wav'), header('RIFF', 'AVI '));
    await fsp.writeFile(path.join(dir, 'short.wav'), Buffer.from('RIFF'));
    expect(await opensAsWavAsync(path.join(dir, 'tone.wav'))).toBe(true);
    expect(await opensAsWavAsync(path.join(dir, 'avi.wav'))).toBe(false);
    expect(await opensAsWavAsync(path.join(dir, 'short.wav'))).toBe(false);
    expect(await opensAsWavAsync(path.join(dir, 'missing.wav'))).toBe(false);
  });

  it('names the WAV inputs of a 600-clip mix like the synchronous check, without holding the event loop', async () => {
    // Each -i was opened and read synchronously: on the user's hard disk the
    // backend froze for seconds at the start of every mix (2026-11-29).
    const clips = Array.from({ length: 600 }, (_, i) => path.join(dir, `segment_${String(i).padStart(4, '0')}.wav`));
    await Promise.all(clips.map((c, i) => fsp.writeFile(c, i % 7 === 0 ? header('RIFF', 'AVI ') : header('RIFF', 'WAVE'))));
    const args = ['-y', '-f', 'lavfi', '-i', 'anullsrc', ...clips.flatMap((c) => ['-i', c]), '-filter_complex', 'amix', 'out.wav'];
    let turned = false;
    const forced = forceWavInputsAsync(args);
    setImmediate(() => {
      turned = true;
    });
    expect(await forced).toEqual(forceWavInputs(args, opensAsWav));
    expect(turned).toBe(true);
  });
});

describe('withThreadLimit: an ffmpeg run within its share of the processor', () => {
  it('caps the filter graphs, each input decoder and the encoder of the output', () => {
    expect(withThreadLimit(['-y', '-i', 'in.mp4', '-i', 'mix.wav', '-filter_complex', '[0:v]scale=1280:-2[v]', '-c:v', 'h264_nvenc', 'out.mp4'], 7)).toEqual([
      '-filter_threads', '7', '-filter_complex_threads', '7',
      '-y', '-threads', '7', '-i', 'in.mp4', '-threads', '7', '-i', 'mix.wav',
      '-filter_complex', '[0:v]scale=1280:-2[v]', '-c:v', 'h264_nvenc', '-threads', '7', 'out.mp4',
    ]);
  });

  it('caps a run whose output is a pipe or nothing', () => {
    expect(withThreadLimit(['-i', 'a.wav', '-af', 'ebur128', '-f', 'null', '-'], 4)).toEqual([
      '-filter_threads', '4', '-filter_complex_threads', '4', '-threads', '4', '-i', 'a.wav', '-af', 'ebur128', '-f', 'null', '-threads', '4', '-',
    ]);
  });

  it('leaves a command with no input, and one that chose its own threads, as they are', () => {
    expect(withThreadLimit(['-hide_banner', '-filters'], 4)).toEqual(['-hide_banner', '-filters']);
    expect(withThreadLimit(['-threads', '2', '-i', 'a.wav', 'b.wav'], 8)).toEqual(['-threads', '2', '-i', 'a.wav', 'b.wav']);
  });
});
