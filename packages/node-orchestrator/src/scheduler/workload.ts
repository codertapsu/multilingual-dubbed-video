/**
 * Classify what a run will COST before starting it.
 *
 * Two facts decide admission:
 *  - does it need the exclusive heavy-engine lane (llama.cpp / whisper.cpp /
 *    LibreTranslate / separation / alignment)? Those engines unload each other,
 *    so at most one such run may execute at a time — a correctness rule, not a
 *    performance preference.
 *  - is it cloud-only? A run whose every phase is a cloud API is network-bound
 *    and barely touches this machine until the final render, so pricing it the
 *    same as a local run would make cloud users queue for resources they are
 *    not consuming.
 *
 * Heaviness is read from the SAME table the launcher uses
 * ({@link isHeavyEngineFamily} over ENGINE_LAUNCH_SPECS), via each provider's
 * `requiresEnginePack` family id — so the classification cannot drift from the
 * eviction behaviour it is protecting against.
 */
import { PIPELINE_STEP_IDS, pipelineStepIndex, type PipelineState, type PipelineStepId, type ProjectSettings } from '@videodubber/shared';
import { isHeavyEngineFamily } from '../engines/engineManager.js';
import { POINTS_PER_CLOUD_RUN, POINTS_PER_LOCAL_RUN } from '../system/capacity.js';
import type { ProviderRegistry } from '../providers/registry.js';

/** What a run will demand of this machine. */
export interface RunWorkload {
  /** Needs the single exclusive heavy-engine lane. */
  needsHeavyEngine: boolean;
  /** Every phase runs in the cloud (cheap locally until render). */
  cloudOnly: boolean;
  /** Admission cost in budget points. */
  points: number;
  /** Engine family that forces the heavy lane (for the UI's explanation). */
  heavyFamily?: string;
  /**
   * The steps of this run that use a heavy engine (a GPU or a big local
   * model): downloads pause during them on a machine that downloads alongside
   * dubbing (providers/download/downloadGate.ts).
   */
  heavySteps: PipelineStepId[];
  /**
   * Only mixes and renders (ffmpeg): a run from audio-mix or render with no
   * heavy engine. Admitted on the light lane (scheduler/admit.ts), never behind
   * a reservation for a GPU dub: a render after edits on a finished part waited
   * about 2 h at the end of the queue during a series (field report B5).
   */
  lightOnly: boolean;
}

/** The provider traits the classifier reads (registry instances satisfy this). */
interface Traits {
  isLocal?: boolean;
  requiresEnginePack?: string;
}

/** Optional context that narrows the classification. */
export interface ClassifyOptions {
  /**
   * Retry origin. Steps BEFORE it are skipped by the runner, so their engines
   * are never started — a retry from `render` must not occupy the heavy lane
   * for a transcription engine it will never touch.
   */
  fromStep?: PipelineStepId;
  /** A separation engine is actually wired (else replace-vocals falls back to ducking). */
  separationAvailable?: boolean;
  /** An alignment engine is actually wired (else forced alignment is skipped). */
  alignmentAvailable?: boolean;
  /**
   * Engine families that will run on a GPU pack on THIS machine (the GPU voice
   * pack is installed, say). Their launch spec is light because the CPU pack is,
   * but the GPU build holds VRAM and takes the heavy lane at runtime
   * (engineManager isHeavyPack), so a run using one must be admitted like any
   * other heavy run. Computed with I/O by the caller; absent = none.
   */
  gpuFamilies?: ReadonlySet<string>;
  /**
   * The engine the run's context work will use (contextEngine.ts: the
   * character sheet and line repairs in the translation step, auto-fit in
   * alignment), as resolved by the caller with I/O. It is not one of the
   * project's provider ids: with the built-in Gemma chat installed, an Argos +
   * Piper run (light by its providers) starts llama.cpp for its repairs and
   * auto-fit, takes the heavy lane at runtime, and a heavy dub admitted beside
   * it fails with ENGINE_BUSY. Absent = none.
   */
  contextEngine?: Traits;
}

/** The pipeline step each heavy-capable phase runs in. */
const PHASE_STEP = {
  stt: 'stt',
  translation: 'translation',
  refine: 'refine',
  tts: 'tts',
  separation: 'audio-mix',
} as const satisfies Record<string, PipelineStepId>;

/**
 * Classify a project's run from its SETTINGS (no I/O, no probing) — so the
 * decision is available the instant the user clicks Start.
 */
export function classifyWorkload(
  settings: ProjectSettings,
  registry: ProviderRegistry,
  opts: ClassifyOptions = {},
): RunWorkload {
  // Which steps will actually execute on this run.
  const fromIndex = opts.fromStep ? pipelineStepIndex(opts.fromStep) : 0;
  const willRun = (step: PipelineStepId): boolean => pipelineStepIndex(step) >= fromIndex;

  const providers: Traits[] = [];
  if (willRun(PHASE_STEP.stt)) providers.push(registry.getStt(settings.sttProviderId));
  if (willRun(PHASE_STEP.translation)) providers.push(registry.getTranslation(settings.translationProviderId));
  if (willRun(PHASE_STEP.tts)) providers.push(registry.getTts(settings.ttsProviderId));
  // The refine step only runs when configured; an unset id must NOT resolve to
  // the default translation provider (registry.get* falls back), or every
  // project would inherit its cost.
  if (settings.refineProviderId && settings.refineProviderId !== 'none' && willRun(PHASE_STEP.refine)) {
    providers.push(registry.getTranslation(settings.refineProviderId));
  }
  const usesContextEngine =
    willRun(PHASE_STEP.translation) || (willRun('alignment') && settings.autoFitOverflow !== false);
  if (opts.contextEngine && usesContextEngine) providers.push(opts.contextEngine);

  const heavy = (family: string | undefined): boolean =>
    isHeavyEngineFamily(family) || (family !== undefined && opts.gpuFamilies?.has(family) === true);
  let heavyFamily = providers.find((p) => heavy(p.requiresEnginePack))?.requiresEnginePack;
  // Two pipeline options pull in heavy engine packs without going through a
  // provider id: vocal separation (audio-mix) and forced alignment (inside the
  // STT step). Both degrade gracefully when their engine isn't installed — the
  // runner falls back to ducking / the original timestamps — so they only
  // claim the heavy lane when the engine can run. Speaker detection does not:
  // its engine is light (CPU, ~150 MB), unlike the WhisperX pass that once
  // carried it.
  if (
    !heavyFamily &&
    settings.originalAudioMode === 'replace-vocals' &&
    opts.separationAvailable !== false &&
    willRun(PHASE_STEP.separation)
  ) {
    heavyFamily = 'audio-separator';
  }
  if (
    !heavyFamily &&
    settings.forcedAlignment === true &&
    opts.alignmentAvailable !== false &&
    willRun(PHASE_STEP.stt)
  ) {
    heavyFamily = 'whisperx';
  }

  const needsHeavyEngine = heavyFamily !== undefined;

  // Step by step: which ones start a heavy engine for this run.
  const heavySteps: PipelineStepId[] = [];
  const ctxHeavy = heavy(opts.contextEngine?.requiresEnginePack);
  const ttsHeavy = heavy((registry.getTts(settings.ttsProviderId) as Traits).requiresEnginePack);
  if (
    willRun(PHASE_STEP.stt) &&
    (heavy((registry.getStt(settings.sttProviderId) as Traits).requiresEnginePack) ||
      (settings.forcedAlignment === true && opts.alignmentAvailable !== false))
  ) {
    heavySteps.push('stt');
  }
  if (willRun(PHASE_STEP.translation) && (heavy((registry.getTranslation(settings.translationProviderId) as Traits).requiresEnginePack) || ctxHeavy)) {
    heavySteps.push('translation');
  }
  // Refine also gives the lines that still fail the checks a second try with
  // the context engine (dubPasses.retryFailingLines), configured or not: a
  // dub sharing the card keeps it from translation to the voices rather than
  // lending it for this step and waiting to get it back.
  if (
    willRun(PHASE_STEP.refine) &&
    ((settings.refineProviderId &&
      settings.refineProviderId !== 'none' &&
      heavy((registry.getTranslation(settings.refineProviderId) as Traits).requiresEnginePack)) ||
      ctxHeavy)
  ) {
    heavySteps.push('refine');
  }
  if (willRun(PHASE_STEP.tts) && ttsHeavy) heavySteps.push('tts');
  if (willRun('alignment') && settings.autoFitOverflow !== false && (ctxHeavy || ttsHeavy)) heavySteps.push('alignment');
  if (
    willRun(PHASE_STEP.separation) &&
    settings.originalAudioMode === 'replace-vocals' &&
    opts.separationAvailable !== false
  ) {
    heavySteps.push('audio-mix');
  }
  // Cloud-only means every phase that will run is remote AND no local engine
  // pack is pulled in by the mix/alignment options. A run with NO remaining
  // provider phases (e.g. retry-from-render) is local work (ffmpeg).
  const cloudOnly =
    !needsHeavyEngine && providers.length > 0 && providers.every((p) => p.isLocal === false);

  // Nothing but the mix and the render runs (alignment may re-voice and
  // re-translate, so a run from alignment is not light).
  const lightOnly = !needsHeavyEngine && fromIndex >= pipelineStepIndex('audio-mix');

  return {
    needsHeavyEngine,
    cloudOnly,
    points: cloudOnly ? POINTS_PER_CLOUD_RUN : POINTS_PER_LOCAL_RUN,
    ...(heavyFamily ? { heavyFamily } : {}),
    heavySteps,
    lightOnly,
  };
}

/**
 * Where a run asked for no step starts working: the first step its saved
 * pipeline has not finished (the runner skips the finished ones, whose
 * outputs exist, so their engines never start). Classified from the start, a
 * dub paused at its mix (Pause all, an update, the user) was a GPU dub: a
 * re-render put back at the head of the queue waited behind two dubs on the
 * card as "gpu-turns" (claude-dubber, 2026-11-28). Undefined when nothing is
 * finished or nothing is saved: the run starts at the beginning.
 */
export function resumeStepOf(state: Pick<PipelineState, 'steps'> | undefined): PipelineStepId | undefined {
  if (!state) return undefined;
  const status = new Map(state.steps.map((s) => [s.id, s.status]));
  const next = PIPELINE_STEP_IDS.find((id) => status.get(id) !== 'completed' && status.get(id) !== 'skipped');
  // All finished: a run now only finds a missing output again (the video, say).
  if (next === undefined) return 'render';
  return next === PIPELINE_STEP_IDS[0] ? undefined : next;
}

/**
 * The last step of a run that can start a heavy engine. Once it is done the
 * run only mixes and renders (ffmpeg), so it can hand the heavy lane to the
 * next queued dub. The lane used to be held to the very end: measured on a
 * 31-minute dub, the GPU then sat idle for the 600 s of mix and render while a
 * second GPU dub waited in the queue.
 *
 * Alignment is heavy because auto-fit re-translates (local LLM) and re-voices
 * (GPU voice); audio-mix only when vocal separation will run in it.
 */
export function lastHeavyStep(
  settings: ProjectSettings,
  opts: Pick<ClassifyOptions, 'separationAvailable'> = {},
): PipelineStepId {
  return settings.originalAudioMode === 'replace-vocals' && opts.separationAvailable !== false ? 'audio-mix' : 'alignment';
}

/** Friendly name for the engine family that forces the heavy lane. */
export function heavyFamilyLabel(family: string | undefined): string {
  switch (family) {
    case 'local-llm':
      return 'the local translation model (TranslateGemma / Gemma)';
    case 'whisper-cpp':
      return 'accelerated whisper.cpp transcription';
    case 'libretranslate':
      return 'the LibreTranslate server';
    case 'audio-separator':
      return 'vocal separation';
    case 'whisperx':
      return 'forced alignment / diarization';
    case 'omnivoice':
      return 'OmniVoice speech synthesis';
    case 'neural-tts':
    case 'vieneu-tts':
      return 'the VieNeu voice on the GPU';
    default:
      return 'a downloadable local engine';
  }
}
