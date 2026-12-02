import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Creating a process is synchronous on Windows, and Defender scans the 168 MB
// ffmpeg.exe / ffprobe.exe inside it when its cache no longer covers them: the
// backend froze 4.6 s at a mix's first ffmpeg on 2026-12-02. Every ffmpeg and
// ffprobe the orchestrator runs starts through media-worker spawnOffLoop.
describe('ffmpeg and ffprobe start off the event loop', () => {
  it('the health check and the downloads never spawn them on the loop', () => {
    for (const file of ['health.ts', join('providers', 'download', 'media.ts')]) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
      expect(source, file).not.toMatch(/\bspawn\(|node:child_process/);
      expect(source, file).toMatch(/spawnOffLoop\(/);
    }
  });
});
