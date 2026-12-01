import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DownloadItem, DownloadQueueEvent, EngineInstallEvent, PipelineState, SetupEvent } from '@videodubber/shared';

import type { PipelineEvent } from '../events.js';
import { AgentSessions } from './agents.js';
import { headerValue, initiatorFromHeaders, runWithInitiator } from './context.js';
import { DubRunTracker } from './dubRuns.js';
import { ActivityRegistry } from './registry.js';
import { RevoiceTracker } from './revoicing.js';
import { followDownloads, followEngineInstalls, followModelInstalls } from './sources.js';

const state = (over: Partial<PipelineState>): PipelineEvent => ({
  type: 'state',
  pipeline: { projectId: 'p1', steps: [], progressPercent: 0, status: 'running', updatedAt: '', ...over },
});

describe('who asked, from the headers', () => {
  it('decodes what the MCP server percent-encodes, and keeps a stray % as it came', () => {
    expect(initiatorFromHeaders({ 'x-vd-initiator': 'mcp', 'x-vd-client': 'Claude%20Desktop', 'x-vd-session': 'mcp-1a2b' })).toEqual({
      kind: 'mcp',
      client: 'Claude Desktop',
      session: 'mcp-1a2b',
    });
    expect(headerValue('M%E1%BA%B9 Claude')).toBe('Mẹ Claude');
    expect(headerValue('100%')).toBe('100%');
    expect(headerValue(['ui', 'mcp'])).toBe('ui');
    expect(headerValue('a\u0007b')).toBe('ab');
    expect(headerValue('x'.repeat(300))).toHaveLength(120);
    expect(initiatorFromHeaders({ 'x-vd-initiator': 'ui' })).toEqual({ kind: 'ui' });
  });
});

describe('connected agents', () => {
  it('lists the MCP sessions of the last hour with their client, calls and last tools', () => {
    let now = Date.UTC(2026, 10, 23, 10, 0, 0);
    const agents = new AgentSessions(() => now);
    const call = (session: string, requestId: string, tool: string, client = 'claude-code') =>
      agents.seen({ 'x-vd-initiator': 'mcp', 'x-vd-session': session, 'x-vd-client': client, 'x-request-id': requestId, 'x-vd-tool': tool });
    call('s1', 'mcp-a', 'get_status');
    call('s1', 'mcp-a', 'get_status'); // the same call's second request
    now += 60_000;
    call('s1', 'mcp-b', 'get_transcript');
    call('s1', 'mcp-c', 'get_status');
    now += 1000;
    call('s2', 'mcp-d', 'start_dubbing', 'Mother Claude');
    agents.seen({ 'x-vd-initiator': 'ui' });
    agents.seen({ 'x-vd-initiator': 'mcp' }); // no session: not counted

    const list = agents.list();
    expect(list.map((s) => s.session)).toEqual(['s2', 's1']);
    expect(list[1]).toMatchObject({ client: 'claude-code', calls: 3, tools: ['get_status', 'get_transcript'] });
    expect(list[1]!.firstAt).toBe(new Date(Date.UTC(2026, 10, 23, 10, 0, 0)).toISOString());
    expect(list[0]).toMatchObject({ client: 'Mother Claude', calls: 1, tools: ['start_dubbing'] });

    now += 61 * 60_000;
    expect(agents.list()).toEqual([]);
  });
});

describe('dub runs as activity', () => {
  it('follows a queued dub to its end, with who asked for it when it was queued', () => {
    const reg = new ActivityRegistry();
    const runs = new DubRunTracker(reg);
    runWithInitiator({ kind: 'mcp', client: 'claude-code' }, () => runs.scheduled({ id: 'p1', name: 'Part 1' }, { queued: true }));
    const [entry] = reg.list({ projectId: 'p1' });
    expect(entry).toMatchObject({ kind: 'dub.run', state: 'waiting', title: 'Dubbing “Part 1”', initiator: { kind: 'mcp', client: 'claude-code' } });

    // Started hours later by the queue, in someone else's context.
    runWithInitiator({ kind: 'ui' }, () => {
      runs.onEvent('p1', state({ status: 'running', currentStep: 'translation', progressPercent: 41.6 }));
      runs.onEvent('p1', state({ status: 'running', currentStep: 'translation', progressPercent: 41.6 }));
    });
    expect(reg.get(entry!.id)).toMatchObject({ state: 'running', percent: 42, message: 'Translate', initiator: { kind: 'mcp' } });
    runs.onEvent('p1', { type: 'done' });
    expect(reg.get(entry!.id)).toMatchObject({ state: 'done', percent: 100 });
    runs.onEvent('p1', { type: 'error', error: { code: 'UNKNOWN', message: 'late' } });
    expect(reg.get(entry!.id)?.state).toBe('done');
  });

  it('leaves the progress a resumed run reads back out of its pace (Xuyên Không Tây Du Ký, finding #10)', () => {
    const reg = new ActivityRegistry();
    let now = 1_000_000;
    const runs = new DubRunTracker(reg, () => now);
    runs.scheduled({ id: 'p3', name: 'Tây Du Ký' }, { queued: false });
    // Resumed: first where the step list stands, then 3 s later the step's
    // saved progress and its 8 finished parts, read back.
    runs.onEvent('p3', state({ status: 'running', currentStep: 'stt', progressPercent: 51 }));
    now += 3_000;
    runs.onEvent('p3', state({ status: 'running', currentStep: 'stt', progressPercent: 86 }));
    // 43 min of real work later: 2 points made, too little to tell.
    now += 43 * 60_000;
    runs.onEvent('p3', state({ status: 'running', currentStep: 'stt', progressPercent: 88 }));
    expect(runs.etaOf('p3')).toBeUndefined();
    // 3 points in 60 min: 11 points left take 3 h 40 min, not the 17 min the read-back made it.
    now += 17 * 60_000;
    runs.onEvent('p3', state({ status: 'running', currentStep: 'stt', progressPercent: 89 }));
    expect(runs.etaOf('p3')).toBe(13_200);
  });

  it('leaves its waits for the graphics card out of its pace, and says nothing while it waits (Quy Khư, finding #13)', () => {
    const reg = new ActivityRegistry();
    let now = 1_000_000;
    const runs = new DubRunTracker(reg, () => now);
    runs.scheduled({ id: 'p4', name: 'Quy Khư 1' }, { queued: false });
    const translating = (progressPercent: number, waiting: boolean): PipelineEvent =>
      state({
        status: 'running',
        currentStep: 'translation',
        progressPercent,
        steps: [
          {
            id: 'translation',
            label: 'Translate',
            status: 'running',
            progressPercent: 0,
            ...(waiting ? { detail: { key: 'step-detail.gpu-wait-dub', params: { name: 'Thái Hư 2' }, text: 'Waiting for the graphics card' } } : {}),
          },
        ],
      });
    runs.onEvent('p4', translating(33, true));
    // An hour at the door of the card: no time left to give, it is the other dub's.
    now += 60 * 60_000;
    runs.onEvent('p4', translating(33, true));
    expect(runs.etaOf('p4')).toBeUndefined();
    // Its turn: 10 points in 10 min of work, 57 points left take 57 min, not the 6 h the wait made it.
    runs.onEvent('p4', translating(33, false));
    now += 10 * 60_000;
    runs.onEvent('p4', translating(43, false));
    expect(runs.etaOf('p4')).toBe(57 * 60);
  });

  // A part at `step`, `percent` into it: the overall percent counts each step as a ninth.
  const STEP_IDS = ['probe-video', 'extract-audio', 'stt', 'translation', 'refine', 'tts', 'alignment', 'audio-mix', 'render'] as const;
  const partAt = (step: (typeof STEP_IDS)[number], percent: number, waiting = false): PipelineEvent => {
    const at = STEP_IDS.indexOf(step);
    return state({
      status: 'running',
      currentStep: step,
      progressPercent: ((at + percent / 100) / 9) * 100,
      steps: STEP_IDS.map((id, i) => ({
        id,
        label: id,
        status: i < at ? 'completed' : i === at ? 'running' : 'pending',
        progressPercent: i < at ? 100 : i === at ? percent : 0,
        ...(i === at && waiting ? { detail: { key: 'step-detail.gpu-wait-dub', params: { name: 'Tây Du Ký 2' }, text: 'Waiting for the graphics card' } } : {}),
      })),
    });
  };
  // What the series' parts took per minute of video: an hour to translate an hour of video, 40 min for the steps after it.
  const TDK_PACE = { translation: 60, refine: 10, tts: 20, alignment: 2, 'audio-mix': 3, render: 5 };

  it("works the time left out step by step once the series' parts say what each step takes (Tây Du Ký 1, finding #19)", () => {
    const reg = new ActivityRegistry();
    let now = 1_000_000;
    const runs = new DubRunTracker(reg, () => now);
    runs.scheduled({ id: 'p5', name: 'Tây Du Ký 1' }, { queued: false });
    // 45 % of the translation is 38 % of the run.
    runs.onEvent('p5', partAt('translation', 0));
    now += 20 * 60_000;
    runs.onEvent('p5', partAt('translation', 20));
    // Half an hour at the door of the card, then its turn again: not work.
    runs.onEvent('p5', partAt('translation', 20, true));
    now += 30 * 60_000;
    runs.onEvent('p5', partAt('translation', 20));
    now += 25 * 60_000;
    runs.onEvent('p5', partAt('translation', 45));
    // By the whole run's pace: 5 points of 100 in 45 min of work, 9 h 18 min left.
    expect(runs.etaOf('p5')).toBe(33_480);
    runs.setTypicalPace('p5', TDK_PACE, 60);
    // 45 points of the translation in 45 min of work: 55 min of it left, then 40 min.
    expect(runs.etaOf('p5')).toBe(95 * 60);
    // Into the next step: its pace is the typical one until it moves 3 points.
    now += 55 * 60_000;
    runs.onEvent('p5', partAt('refine', 0));
    expect(runs.etaOf('p5')).toBe(40 * 60);
    // A run not followed (or over) learns nothing.
    runs.setTypicalPace('nope', { render: 1 }, 1);
  });

  it("leaves out of a step's own pace the progress it reads back when taken up after a pause", () => {
    const reg = new ActivityRegistry();
    let now = 1_000_000;
    const runs = new DubRunTracker(reg, () => now);
    runs.scheduled({ id: 'p6', name: 'Tây Du Ký 3' }, { queued: false });
    runs.setTypicalPace('p6', TDK_PACE, 60);
    // The step starts at 0 and reads its saved 9 % back a second later: a point of the run, under the run's own rule.
    runs.onEvent('p6', partAt('translation', 0));
    now += 1000;
    runs.onEvent('p6', partAt('translation', 9));
    now += 10 * 60_000;
    runs.onEvent('p6', partAt('translation', 19));
    // 10 points in 10 min: 81 min of it left, then 40 min (counted from 0, 19 points made it 43 min).
    expect(runs.etaOf('p6')).toBe(121 * 60);
  });

  it('gives the time left from the run\'s own pace, and every text as a phrase the app translates', () => {
    const reg = new ActivityRegistry();
    let now = 1_000_000;
    const runs = new DubRunTracker(reg, () => now);
    runs.scheduled({ id: 'p2', name: 'Part 2' }, { queued: false });
    const [entry] = reg.list({ projectId: 'p2' });
    expect(entry).toMatchObject({ titlePhrase: { key: 'activity.text.dub-run', params: { name: 'Part 2' } }, messagePhrase: { key: 'activity.text.starting' } });
    // Resumed at 60 %: the estimate counts only what this run did.
    runs.onEvent('p2', state({ status: 'running', currentStep: 'tts', progressPercent: 60 }));
    expect(reg.get(entry!.id)?.etaSec).toBeUndefined();
    now += 100_000;
    runs.onEvent('p2', state({ status: 'running', currentStep: 'tts', progressPercent: 70 }));
    // 10 points in 100 s: 30 points left take 300 s.
    expect(reg.get(entry!.id)).toMatchObject({ etaSec: 300, messagePhrase: { key: 'opt.step.tts' } });
    expect(runs.etaOf('p2')).toBe(300);
    // Nothing moves for 200 s: the time left grows with it, when asked (it
    // read "about 8 min" for an hour, 2026-11-27), and the list follows at
    // the next write, as it drifted by more than a minute.
    now += 200_000;
    expect(runs.etaOf('p2')).toBe(900);
    runs.onEvent('p2', state({ status: 'running', currentStep: 'tts', progressPercent: 70 }));
    expect(reg.get(entry!.id)?.etaSec).toBe(900);
    now += 10_000;
    runs.onEvent('p2', state({ status: 'running', currentStep: 'tts', progressPercent: 70 }));
    expect(reg.get(entry!.id)?.etaSec).toBe(900);
    runs.onEvent('p2', state({ status: 'paused', currentStep: 'tts', pausedStep: 'tts', progressPercent: 70 }));
    expect(reg.get(entry!.id)).toMatchObject({ state: 'cancelled', messagePhrase: { key: 'activity.text.paused-at', params: { stepKey: 'opt.step.tts' } } });
  });

  it('says a render is a render, a pause a pause, and a review stop a stop for the user', () => {
    const reg = new ActivityRegistry();
    const runs = new DubRunTracker(reg);
    runs.scheduled({ id: 'r', name: 'R' }, { queued: false, fromStep: 'render' });
    expect(reg.list({ projectId: 'r' })[0]).toMatchObject({ kind: 'dub.render', title: 'Rendering “R”' });

    runs.scheduled({ id: 'p', name: 'P' }, { queued: false });
    // A continued run re-reads its old pause first: not its end.
    runs.onEvent('p', state({ status: 'paused' }));
    expect(reg.list({ projectId: 'p' })[0]?.state).toBe('running');
    runs.onEvent('p', state({ status: 'running', currentStep: 'tts', progressPercent: 70 }));
    runs.onEvent('p', state({ status: 'paused', pausedStep: 'tts' }));
    expect(reg.list({ projectId: 'p' })[0]).toMatchObject({ state: 'cancelled', message: expect.stringContaining('Paused at “') });

    runs.scheduled({ id: 'v', name: 'V' }, { queued: false });
    runs.onEvent('v', state({ status: 'running', currentStep: 'refine', progressPercent: 40 }));
    runs.onEvent('v', state({ status: 'running', awaitingReview: true }));
    expect(reg.list({ projectId: 'v' })[0]).toMatchObject({ state: 'done', result: expect.stringContaining('review') });
  });

  it('ends what leaves the queue unstarted, or stops without an event', () => {
    const reg = new ActivityRegistry();
    const runs = new DubRunTracker(reg);
    runs.scheduled({ id: 'q', name: 'Q' }, { queued: true });
    runs.dequeued('q');
    expect(reg.list({ projectId: 'q' })[0]).toMatchObject({ state: 'cancelled', message: 'Taken out of the queue' });
    runs.scheduled({ id: 'x', name: 'X' }, { queued: false });
    runs.ended('x');
    expect(reg.list({ projectId: 'x' })[0]?.state).toBe('cancelled');
  });

  it('says why a queued dub waits, once per reason, and nothing more once it runs', () => {
    // A re-render waited 24 minutes for memory under "Waiting in the queue",
    // and afterwards nothing said why (claude-dubber, 2026-12-01).
    const reg = new ActivityRegistry();
    const runs = new DubRunTracker(reg);
    runs.scheduled({ id: 'p1', name: 'Part 1' }, { queued: true, fromStep: 'audio-mix' });
    const id = reg.list({ projectId: 'p1' })[0]!.id;
    const patch = vi.spyOn(reg, 'patch');
    runs.waiting('p1', { reason: 'pressure' });
    expect(reg.get(id)).toMatchObject({
      state: 'waiting',
      message: 'Waiting: the computer is short of memory',
      messagePhrase: { key: 'activity.text.wait-memory' },
    });
    runs.waiting('p1', { reason: 'pressure' });
    expect(patch).toHaveBeenCalledTimes(1);
    runs.waiting('p1', { reason: 'gpu-hold', heldBy: 'Voice Mask' });
    expect(reg.get(id)).toMatchObject({
      message: 'Waiting: Voice Mask is using the graphics card',
      messagePhrase: { key: 'activity.text.wait-gpu-hold', params: { app: 'Voice Mask' } },
    });
    runs.onEvent('p1', state({ status: 'running', currentStep: 'audio-mix', progressPercent: 78 }));
    runs.waiting('p1', { reason: 'pressure' });
    expect(reg.get(id)).toMatchObject({ state: 'running', message: 'Mix Audio' });
  });

  it('gives a queue read back at start-up the asker of the project’s last run', () => {
    const reg = new ActivityRegistry();
    const runs = new DubRunTracker(reg);
    // Re-queued before the activity was read back…
    runs.scheduled({ id: 'p9', name: 'P9' }, { queued: true, restored: true });
    const open = reg.list({ projectId: 'p9' })[0]!;
    expect(open.initiator).toEqual({ kind: 'scheduler' });
    reg.restore([
      { id: 'act_old', kind: 'dub.run', title: 'Dubbing', projectId: 'p9', initiator: { kind: 'mcp', client: 'claude-code' }, state: 'cancelled', percent: null, startedAt: '2026-11-22T10:00:00.000Z', updatedAt: '2026-11-22T10:00:00.000Z', endedAt: '2026-11-22T10:00:00.000Z' },
    ]);
    runs.adoptRestored();
    expect(reg.get(open.id)?.initiator).toEqual({ kind: 'mcp', client: 'claude-code' });
  });
});

describe('re-voicing batches', () => {
  it('makes one entry per batch, with the progress the agent says is left', () => {
    const reg = new ActivityRegistry();
    const revoice = new RevoiceTracker(reg, 60_000);
    const agent = { kind: 'mcp' as const, session: 's1' };
    for (let left = 3; left >= 1; left--) {
      revoice.started('p1', agent, left);
      revoice.ended('p1', agent, true);
    }
    const entries = reg.list({ projectId: 'p1' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'voices.regenerate', state: 'done', result: 'Re-voiced 3 line(s)', initiator: agent });
  });

  it('ends a batch with no count after a pause, and keeps two askers apart', () => {
    vi.useFakeTimers();
    try {
      const reg = new ActivityRegistry();
      const revoice = new RevoiceTracker(reg, 90_000);
      const ui = { kind: 'ui' as const };
      const agent = { kind: 'mcp' as const, session: 's1' };
      revoice.started('p1', ui);
      revoice.started('p1', agent, 5);
      revoice.ended('p1', ui, true);
      revoice.ended('p1', agent, false, 'engine failed');
      expect(reg.list({ projectId: 'p1', active: true })).toHaveLength(2);
      expect(reg.list({ projectId: 'p1' }).find((e) => e.initiator.kind === 'mcp')).toMatchObject({ percent: 20, message: '0 line(s) re-voiced, 1 failed, 4 left' });
      vi.advanceTimersByTime(90_001);
      const ended = reg.list({ projectId: 'p1' });
      expect(ended.find((e) => e.initiator.kind === 'ui')).toMatchObject({ state: 'done', result: 'Re-voiced 1 line(s)' });
      expect(ended.find((e) => e.initiator.kind === 'mcp')).toMatchObject({ state: 'failed' });
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A stream that replays nothing and lets the test emit. */
function stream<E>() {
  const listeners = new Set<(e: E) => void>();
  return {
    subscribe(l: (e: E) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(e: E) {
      for (const l of listeners) l(e);
    },
  };
}

describe('installs and downloads as activity', () => {
  it('follows an engine install and a model download to their ends', () => {
    const reg = new ActivityRegistry();
    const engines = stream<EngineInstallEvent>();
    const models = stream<SetupEvent>();
    followEngineInstalls(engines, reg, (id) => `Pack ${id}`);
    followModelInstalls(models, reg);
    engines.emit({ type: 'progress', packId: 'tts-vieneu', percent: 12.4, message: 'downloading' });
    engines.emit({ type: 'log', level: 'info', message: 'x' });
    engines.emit({ type: 'error', packId: 'tts-vieneu', error: { code: 'ENGINE_PACK_FAILED', message: 'checksum' } });
    models.emit({ type: 'progress', item: 'whisper:large-v3', percent: 5, message: '' });
    models.emit({ type: 'progress', item: 'argos:en->vi', percent: 5, message: '' });
    models.emit({ type: 'item-done', item: 'whisper:large-v3' });
    models.emit({ type: 'done', status: {} as never });
    const all = reg.list();
    expect(all.find((e) => e.kind === 'engine.install')).toMatchObject({ title: 'Installing Pack tts-vieneu', state: 'failed', error: { code: 'ENGINE_PACK_FAILED' } });
    expect(all.filter((e) => e.kind === 'model.install').map((e) => [e.title, e.state]).sort()).toEqual([
      ['Downloading the speech model large-v3', 'done'],
      ['Downloading the translation pack en → vi', 'done'],
    ]);
  });

  it('follows a download from waiting to done; the finished list replayed at start is not work', () => {
    const reg = new ActivityRegistry();
    const queue = stream<DownloadQueueEvent>();
    followDownloads(queue, reg);
    const item = (over: Partial<DownloadItem>): DownloadItem => ({
      id: 'dl_1',
      input: 'BV1xx',
      page: 1,
      state: 'queued',
      percent: null,
      attempts: 0,
      createdAt: '',
      updatedAt: '',
      ...over,
    });
    queue.emit({ type: 'item', item: item({ id: 'dl_old', state: 'done' }), replay: true });
    queue.emit({ type: 'item', item: item({}) });
    expect(reg.list()).toHaveLength(1);
    expect(reg.list()[0]).toMatchObject({ kind: 'download', state: 'waiting', title: 'Downloading “BV1xx”' });
    queue.emit({ type: 'item', item: item({ state: 'downloading', percent: 33, source: { title: 'Xuyên Không' } as never }) });
    expect(reg.list()[0]).toMatchObject({ state: 'running', percent: 33, title: 'Downloading “Xuyên Không”' });
    queue.emit({ type: 'item', item: item({ state: 'queued', heldBy: 'gpu-heavy' }) });
    expect(reg.list()[0]).toMatchObject({ state: 'waiting', message: 'Waiting: a dub is using the GPU' });
    // This machine's own kind of path: a Windows one is a single name to path.basename on macOS.
    queue.emit({ type: 'item', item: item({ state: 'done', filePath: path.join(os.tmpdir(), 'v', 'x.mp4') }) });
    expect(reg.list()[0]).toMatchObject({ state: 'done', result: 'Saved as x.mp4' });
  });
});
