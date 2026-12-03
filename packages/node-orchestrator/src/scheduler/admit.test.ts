import { describe, expect, it } from 'vitest';
import { decideAdmissions, type AdmissionCandidate, type RunningRun } from './admit.js';

const local = (id: string): AdmissionCandidate => ({ projectId: id, points: 2, needsHeavyEngine: false });
const cloud = (id: string): AdmissionCandidate => ({ projectId: id, points: 1, needsHeavyEngine: false });
const heavy = (id: string): AdmissionCandidate => ({ projectId: id, points: 2, needsHeavyEngine: true });
const runningLocal = (id: string): RunningRun => ({ projectId: id, points: 2, needsHeavyEngine: false });
const runningHeavy = (id: string): RunningRun => ({ projectId: id, points: 2, needsHeavyEngine: true });

const ctx = (budgetPoints: number, paused = false) => ({ budgetPoints, paused });

describe('decideAdmissions', () => {
  it('starts as many runs as the points budget allows, in queue order', () => {
    // 2 slots = 4 points; three local runs (2 each) -> the first two start.
    const d = decideAdmissions([local('a'), local('b'), local('c')], [], ctx(4));
    expect(d.start).toEqual(['a', 'b']);
    expect(d.held.get('c')?.reason).toBe('no-slot');
  });

  it('prices cloud-only runs cheaper, so more of them fit', () => {
    const d = decideAdmissions([cloud('a'), cloud('b'), cloud('c'), cloud('d')], [], ctx(4));
    expect(d.start).toEqual(['a', 'b', 'c', 'd']);
  });

  it('counts what is already running against the budget', () => {
    const d = decideAdmissions([local('b')], [runningLocal('a')], ctx(4));
    expect(d.start).toEqual(['b']);
    const full = decideAdmissions([local('c')], [runningLocal('a'), runningLocal('b')], ctx(4));
    expect(full.start).toEqual([]);
    expect(full.held.get('c')?.reason).toBe('no-slot');
  });

  it('allows only ONE heavy run at a time, whatever the budget', () => {
    const d = decideAdmissions([heavy('a'), heavy('b')], [], ctx(100));
    expect(d.start).toEqual(['a']);
    expect(d.held.get('b')?.reason).toBe('heavy-busy');
    // And none at all while a heavy run is already executing.
    const blocked = decideAdmissions([heavy('b')], [runningHeavy('a')], ctx(100));
    expect(blocked.start).toEqual([]);
    expect(blocked.held.get('b')?.reason).toBe('heavy-busy');
  });

  it('lets a LIGHT run start while a heavy one is executing (if points allow)', () => {
    const d = decideAdmissions([cloud('b')], [runningHeavy('a')], ctx(4));
    expect(d.start).toEqual(['b']);
  });

  it('names the blocking project in the heavy-busy message', () => {
    const d = decideAdmissions([heavy('b')], [runningHeavy('a')], {
      ...ctx(100),
      nameOf: (id) => (id === 'a' ? 'Ocean Doc' : undefined),
    });
    expect(d.held.get('b')?.message).toContain('Ocean Doc');
  });

  it('reserves the blocked head so cheap runs backfill but cannot starve it', () => {
    // Budget 4, one local running (2 used, 2 free). Head is a local run (2) —
    // it fits exactly, so it starts.
    expect(decideAdmissions([local('b'), cloud('c')], [runningLocal('a')], ctx(4)).start).toEqual(['b']);
    // Now budget 3: the head (2) does not fit in the 1 free point, so it is
    // held AND reserves its 2 points — the cheap cloud run behind it must NOT
    // consume the last point.
    const d = decideAdmissions([local('b'), cloud('c')], [runningLocal('a')], ctx(3));
    expect(d.start).toEqual([]);
    expect(d.held.get('b')?.reason).toBe('no-slot');
    expect(d.held.get('c')?.reason).toBe('no-slot');
  });

  it('backfills behind a heavy-blocked head only within the reservation', () => {
    // Heavy head is blocked by the running heavy job and reserves 2 points;
    // budget 6 - 2 used - 2 reserved = 2 free, so both cloud runs (1 each) fit.
    const d = decideAdmissions([heavy('b'), cloud('c'), cloud('d')], [runningHeavy('a')], ctx(6));
    expect(d.start).toEqual(['c', 'd']);
    expect(d.held.get('b')?.reason).toBe('heavy-busy');
  });

  it('starts nothing while the queue is paused, and says so', () => {
    const d = decideAdmissions([local('a'), cloud('b')], [], ctx(100, true));
    expect(d.start).toEqual([]);
    expect(d.held.get('a')?.reason).toBe('paused');
    expect(d.held.get('b')?.message).toMatch(/paused/i);
  });

  it('is a no-op on an empty queue', () => {
    expect(decideAdmissions([], [runningLocal('a')], ctx(4))).toEqual({ start: [], held: new Map() });
  });
});

describe('decideAdmissions — the light lane (mix and render only)', () => {
  const render = (id: string): AdmissionCandidate => ({ projectId: id, points: 2, needsHeavyEngine: false, lightOnly: true });
  const runningRender = (id: string): RunningRun => ({ projectId: id, points: 2, needsHeavyEngine: false, lightOnly: true });

  it('starts a render-only run behind a GPU dub waiting for its turn, and outside a full budget', () => {
    // Budget 2 is full (one local run), the heavy head is blocked and reserves.
    const d = decideAdmissions([heavy('h'), render('r')], [runningHeavy('a')], ctx(2));
    expect(d.start).toEqual(['r']);
    expect(d.held.get('h')?.reason).toBe('heavy-busy');
  });

  it('runs one render at a time on the light lane, and its points never block the budget', () => {
    const d = decideAdmissions([render('r2'), local('b')], [runningRender('r1')], ctx(2));
    expect(d.start).toEqual(['b']);
    expect(d.held.get('r2')?.reason).toBe('no-slot');
  });

  it('starts nothing on the light lane while the queue is paused', () => {
    expect(decideAdmissions([render('r')], [], ctx(4, true)).start).toEqual([]);
  });

  it('holds a render while a full dub runs on a computer under pressure, and only then (part 16, 2026-11-24)', () => {
    const squeezed = decideAdmissions([render('r')], [runningHeavy('a')], { ...ctx(2), pressure: true });
    expect(squeezed.start).toEqual([]);
    expect(squeezed.held.get('r')).toMatchObject({ reason: 'pressure', message: expect.stringContaining('short of memory') });
    // No dub beside it, or memory to spare: the render goes.
    expect(decideAdmissions([render('r')], [], { ...ctx(2), pressure: true }).start).toEqual(['r']);
    expect(decideAdmissions([render('r')], [runningHeavy('a')], ctx(2)).start).toEqual(['r']);
  });

  it('starts a render beside a full dub under pressure when there is room for it, one at a time (TDK parts 1 and 4, B1)', () => {
    const roomy = decideAdmissions([render('r'), render('s')], [runningHeavy('a')], { ...ctx(2), pressure: true, lightRoom: true, lightSlots: 1 });
    expect(roomy.start).toEqual(['r']);
    expect(roomy.held.get('s')?.reason).toBe('no-slot');
    // No room: it waits, and says it can start before the dub ends.
    const tight = decideAdmissions([render('r')], [runningHeavy('a')], { ...ctx(2), pressure: true, lightRoom: false });
    expect(tight.held.get('r')).toMatchObject({ reason: 'pressure', message: expect.stringContaining('when there is room for it') });
  });
});

describe('decideAdmissions — external heavy-lane holder (editor actions)', () => {
  it('holds a heavy candidate while an EDITOR action owns the lane', () => {
    // Review finding: the scheduler only saw pipeline runs, so it dispatched a
    // heavy dub straight into ENGINE_BUSY while the editor held the lane.
    const d = decideAdmissions([heavy('b')], [], { ...ctx(100), externalHeavyOwner: 'editor:p1' });
    expect(d.start).toEqual([]);
    expect(d.held.get('b')?.reason).toBe('heavy-busy');
    expect(d.held.get('b')?.message).toMatch(/edit/i);
  });

  it('names the project being edited when it can be resolved', () => {
    const d = decideAdmissions([heavy('b')], [], {
      ...ctx(100),
      externalHeavyOwner: 'editor:p1',
      nameOf: (id) => (id === 'p1' ? 'Ocean Doc' : undefined),
    });
    expect(d.held.get('b')?.message).toContain('Ocean Doc');
  });

  it('still admits LIGHT runs while the editor holds the lane', () => {
    const d = decideAdmissions([cloud('b')], [], { ...ctx(4), externalHeavyOwner: 'editor:p1' });
    expect(d.start).toEqual(['b']);
  });
});

describe('decideAdmissions — another app holds the graphics card (Voice Mask, scheduler/gpuHolds.ts)', () => {
  const held = { ...ctx(100), externalHeavyOwner: 'hold:voice-mask' };

  it('a heavy dub waits, saying who holds the card', () => {
    const d = decideAdmissions([heavy('b')], [], held);
    expect(d.start).toEqual([]);
    expect(d.held.get('b')).toEqual({ reason: 'gpu-hold', message: 'Waiting: Voice Mask is using the graphics card.', heldBy: 'Voice Mask' });
  });

  it('dubs that need no heavy engine, and renders, still start', () => {
    const render = { projectId: 'r', points: 2, needsHeavyEngine: false, lightOnly: true };
    expect(decideAdmissions([local('a'), cloud('c'), render], [], held).start).toEqual(['a', 'c', 'r']);
  });

  it('a dub already on the lane is the holder the waiting see: the hold never takes its place', () => {
    const d = decideAdmissions([heavy('b')], [runningHeavy('a')], { ...held, nameOf: (id) => (id === 'a' ? 'Part 3' : undefined) });
    expect(d.held.get('b')).toMatchObject({ reason: 'heavy-busy' });
    expect(d.held.get('b')?.message).toContain('Part 3');
  });

  it('another holder is named by its id', () => {
    expect(decideAdmissions([heavy('b')], [], { ...ctx(100), externalHeavyOwner: 'hold:other-app' }).held.get('b')?.message).toBe(
      'Waiting: other-app is using the graphics card.',
    );
  });
});

describe('decideAdmissions: dubs taking turns on the graphics card (shareGpu)', () => {
  const sharing = (budgetPoints: number, extra: Record<string, unknown> = {}) => ({ ...ctx(budgetPoints), shareGpu: true, ...extra });

  it('admits a second heavy dub beside the first: they take turns on the card inside their runs', () => {
    const d = decideAdmissions([heavy('b'), heavy('c')], [runningHeavy('a')], sharing(100));
    expect(d.start).toEqual(['b']);
    expect(d.held.get('c')).toMatchObject({ reason: 'gpu-turns', message: expect.stringContaining('2 dubs already take turns') });
    // From an idle machine, two start together; dubs that need no card still start beside them.
    expect(decideAdmissions([heavy('a'), heavy('b'), heavy('c'), local('x')], [], sharing(100)).start).toEqual(['a', 'b', 'x']);
    // A dub that handed the card on for good (only its mix and render left) leaves room for the next.
    expect(decideAdmissions([heavy('c')], [runningHeavy('a'), runningLocal('b')], sharing(100)).start).toEqual(['c']);
    // And the points budget still holds.
    expect(decideAdmissions([heavy('b')], [runningHeavy('a'), runningLocal('x')], sharing(4)).held.get('b')?.reason).toBe('no-slot');
  });

  it('an edit or a voice preview on the card keeps no dub in the queue', () => {
    expect(decideAdmissions([heavy('b')], [], sharing(4, { externalHeavyOwner: 'editor:proj_x' })).start).toEqual(['b']);
    expect(decideAdmissions([heavy('b')], [], sharing(4, { externalHeavyOwner: 'preview:vieneu-1' })).start).toEqual(['b']);
  });

  it('another app holding the card still keeps new heavy dubs queued, saying who', () => {
    const d = decideAdmissions([heavy('b'), local('c')], [runningHeavy('a')], sharing(100, { externalHeavyOwner: 'hold:voice-mask' }));
    expect(d.start).toEqual(['c']);
    expect(d.held.get('b')).toEqual({ reason: 'gpu-hold', message: 'Waiting: Voice Mask is using the graphics card.', heldBy: 'Voice Mask' });
  });

  it('short of memory, a second heavy dub waits for room; the first one starts', () => {
    const d = decideAdmissions([heavy('a'), heavy('b')], [], sharing(100, { pressure: true }));
    expect(d.start).toEqual(['a']);
    expect(d.held.get('b')?.reason).toBe('pressure');
    expect(decideAdmissions([heavy('b')], [runningHeavy('a')], sharing(100, { pressure: true })).held.get('b')?.reason).toBe('pressure');
  });

  it('off, one heavy dub at a time, as before', () => {
    const d = decideAdmissions([heavy('b')], [runningHeavy('a')], { ...ctx(100), shareGpu: false });
    expect(d.start).toEqual([]);
    expect(d.held.get('b')?.reason).toBe('heavy-busy');
  });
});
