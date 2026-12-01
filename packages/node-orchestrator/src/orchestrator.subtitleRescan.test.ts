/**
 * Adding the subtitles a transcript lacks (MCP rescan_subtitles): a dry run
 * plans and keeps what it read, the apply reuses it and keeps every other
 * line as it was, and one undo puts the transcript back exactly, song marks
 * and voices included (claude-dubber, 2026-12-01, finding #16b).
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptSegment } from '@videodubber/shared';

import { listEdits } from './activity/history.js';
import { undoEdit } from './activity/undo.js';
import { loadConfig } from './config.js';
import { EventBusRegistry } from './events.js';
import { LocalJobOrchestrator } from './orchestrator.js';
import { PRESENCE_RULES } from './pipeline/subtitleCoverage.js';
import {
  FakeMediaService,
  FakeSttProvider,
  FakeTranslationProvider,
  FakeTtsProvider,
  createProjectInput,
  fakeMediaInfo,
  fakeRegistry,
  writeDummyVideo,
} from './test/fixtures.js';
import { ProjectStore } from './workspace/projectStore.js';

let tmp: string;
let store: ProjectStore;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'vd-rescan-'));
  store = new ProjectStore(path.join(tmp, 'projects'));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const ev = (startMs: number, endMs: number) => ({ startMs, endMs });
// The transcript as a series' clean-up left it: speakers set, a song mark, a voice.
const LINES: TranscriptSegment[] = [
  { id: 'seg_0001', index: 0, startMs: 0, endMs: 900, sourceText: '你可愿西行', speakerId: 'SPEAKER_106' },
  { id: 'seg_0002', index: 1, startMs: 1000, endMs: 4000, sourceText: '老僧多谢', speakerId: 'SPEAKER_116', voiceId: 'vi-thu' },
  { id: 'seg_0003', index: 2, startMs: 4200, endMs: 5000, sourceText: '去吧', speakerId: 'SPEAKER_100', song: true },
  { id: 'seg_0004', index: 3, startMs: 8000, endMs: 9000, sourceText: '走', speakerId: 'SPEAKER_101' },
];
// The scan the transcript was read from: 1,000-4,000 held two subtitles, 6,000-7,000 read empty.
const OLD = [ev(0, 900), ev(1000, 4000), ev(4200, 5000), ev(6000, 7000), ev(8000, 9000)];
const NEW = [ev(0, 900), ev(1000, 2400), ev(2600, 4000), ev(4200, 5000), ev(6000, 7000), ev(8000, 9000)];
const SAYS: [number, number, string][] = [
  [1000, 2400, '老僧多谢'],
  [2600, 4000, '圣僧点化'],
  [6000, 7000, '好人难做'],
];

async function setup() {
  let times: number[] = [];
  const counts = { scans: 0, frames: 0 };
  const media = Object.assign(new FakeMediaService({ mediaInfo: fakeMediaInfo(60_000) }), {
    async scanSubtitlePresence() {
      counts.scans += 1;
      return { fps: 5, startMs: 0, endMs: 10_000, frames: 50, framesWithText: 40, events: NEW };
    },
    async readBandFrames(_input: string, req: { timesMs: readonly number[]; outputPath: string }) {
      times = [...req.timesMs];
      counts.frames += times.length;
      await fsp.writeFile(req.outputPath, Buffer.alloc(4));
      return { width: 2, height: 2, count: times.length, indexOf: times.map((_, k) => k) };
    },
  });
  const ocr = {
    async read() {
      return times.map((t, index) => {
        const text = SAYS.find(([from, to]) => t >= from && t < to)?.[2] ?? '';
        return { index, text, confidence: text ? 0.99 : 0, lines: text ? 1 : 0 };
      });
    },
  };
  const orchestrator = new LocalJobOrchestrator({
    config: loadConfig({ projectsDir: path.join(tmp, 'projects') }),
    store,
    media,
    ocr,
    registry: fakeRegistry(new FakeSttProvider([]), new FakeTranslationProvider(), new FakeTtsProvider(() => 900)),
    bus: new EventBusRegistry(),
  });
  const project = await orchestrator.createProject(createProjectInput(await writeDummyVideo(tmp), { sourceLanguage: 'zh' }));
  const paths = store.paths(project.id);
  await fsp.mkdir(path.dirname(paths.sourceJson), { recursive: true });
  await fsp.mkdir(paths.audioDir, { recursive: true });
  await fsp.writeFile(paths.sourceJson, JSON.stringify({ segments: LINES }), 'utf8');
  await fsp.writeFile(
    paths.subtitlePresenceJson,
    JSON.stringify({ at: 't', band: { y: 0.82, h: 0.08 }, bandFrom: 'detection', window: { startMs: 0 }, frames: 50, framesWithText: 40, events: OLD }),
    'utf8',
  );
  return { orchestrator, id: project.id, paths, counts };
}

const segmentsOf = async (file: string): Promise<TranscriptSegment[]> => (JSON.parse(await fsp.readFile(file, 'utf8')) as { segments: TranscriptSegment[] }).segments;

async function finished(orchestrator: LocalJobOrchestrator, id: string, jobId: string) {
  await vi.waitFor(() => expect(orchestrator.subtitleRescanJob(id, jobId)?.state).not.toBe('running'), { timeout: 5_000 });
  return orchestrator.subtitleRescanJob(id, jobId)!;
}

describe('rescanning the subtitles of a transcript (rescan_subtitles)', () => {
  it('plans first and changes nothing, then applies what it read, keeping every other line as it was', async () => {
    const { orchestrator, id, paths, counts } = await setup();
    const dry = await finished(orchestrator, id, (await orchestrator.rescanSubtitles(id)).job.id);
    expect(dry).toMatchObject({ state: 'done', result: { applied: false, added: 1, split: 1, subtitles: { before: 5, now: 6 }, readNow: 3 } });
    expect(await segmentsOf(paths.sourceJson)).toEqual(LINES);
    const report = JSON.parse(await fsp.readFile(dry.result!.reportPath, 'utf8')) as {
      changes: { kind: string; text: string }[];
      skipped: unknown[];
      skipCounts: Record<string, number>;
    };
    // The counts by reason and every skip itself, both kept.
    expect(Array.isArray(report.skipped)).toBe(true);
    expect(report.skipCounts).toEqual(dry.result!.skipped);
    expect(report.changes.map((c) => [c.kind, c.text])).toEqual([
      ['split', '圣僧点化'],
      ['added', '好人难做'],
    ]);

    const applied = await finished(orchestrator, id, (await orchestrator.rescanSubtitles(id, { apply: true })).job.id);
    expect(applied.result).toMatchObject({ applied: true, added: 1, split: 1, readNow: 0 });
    // The dry run's scan and reads were the apply's.
    expect(counts).toEqual({ scans: 1, frames: 3 });
    const now = await segmentsOf(paths.sourceJson);
    expect(now.map((l) => [l.id, l.startMs, l.endMs, l.sourceText, l.speakerId ?? null])).toEqual([
      ['seg_0001', 0, 900, '你可愿西行', 'SPEAKER_106'],
      ['seg_0002', 1000, 2400, '老僧多谢', 'SPEAKER_116'],
      ['seg_0003', 2600, 4000, '圣僧点化', 'SPEAKER_116'],
      ['seg_0004', 4200, 5000, '去吧', 'SPEAKER_100'],
      ['seg_0005', 6000, 7000, '好人难做', 'SPEAKER_100'],
      ['seg_0006', 8000, 9000, '走', 'SPEAKER_101'],
    ]);
    expect(now[1]).toMatchObject({ voiceId: 'vi-thu' });
    expect(now[3]).toMatchObject({ song: true });
    expect(now.filter((l) => l.speakerLowConfidence).map((l) => l.id)).toEqual(['seg_0003', 'seg_0005']);
    // Today's scan is the project's now, and the kept reads are gone.
    const presence = JSON.parse(await fsp.readFile(paths.subtitlePresenceJson, 'utf8')) as { rules: number; events: unknown[] };
    expect(presence).toMatchObject({ rules: PRESENCE_RULES, events: NEW });
    await expect(fsp.stat(path.join(paths.audioDir, 'subtitle_rescan.json'))).rejects.toThrow();

    // One undo puts every line back exactly as it was, its song mark and voice included.
    const [entry] = await listEdits(id);
    expect(entry).toMatchObject({ summaryKey: 'history.summary.subtitles-merged', summaryParams: { added: 1, split: 1 } });
    await undoEdit(
      {
        paths: (p) => store.paths(p),
        replaceSourceLines: (p, from, to, lines, opts) => orchestrator.replaceSourceLines(p, from, to, lines, opts),
        patchSegments: (p, patches, opts) => orchestrator.patchSegments(p, patches, opts),
        restoreSourceRange: (p, from, to, segments, opts) => orchestrator.restoreSourceRange(p, from, to, segments, opts),
      },
      id,
      entry!.id,
    );
    expect(await segmentsOf(paths.sourceJson)).toEqual(LINES);
  });

  it('refuses a project whose subtitles were never read from the picture, and one already translated', async () => {
    const { orchestrator, id, paths } = await setup();
    await fsp.rm(paths.subtitlePresenceJson);
    await expect(orchestrator.rescanSubtitles(id)).rejects.toThrow(/never read from the picture/);
    const again = await setup();
    await fsp.writeFile(again.paths.translatedJson, JSON.stringify({ segments: LINES }), 'utf8');
    await expect(again.orchestrator.rescanSubtitles(again.id, { apply: true })).rejects.toThrow(/already translated/);
  });
});
