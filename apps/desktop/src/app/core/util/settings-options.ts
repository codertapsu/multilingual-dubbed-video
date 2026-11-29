/**
 * Display metadata + option lists for the editable project settings shown in the
 * editor's "Project settings / re-dub" panel. Mirrors the labels the new-project
 * wizard uses (kept in sync by hand), plus the mapping from a changed setting to
 * the earliest pipeline stage that must re-run — so the editor can recommend the
 * right "Re-dub from …" stage.
 *
 * The `label` fields are TRANSLATION KEYS, not display text — pipe them.
 */
import type {
  OriginalAudioMode,
  OutputLoudness,
  PipelineStepId,
  ProjectSettings,
  RenderQuality,
  TimeStretchEngine,
} from '../models';

export const ORIGINAL_AUDIO_MODE_LABELS: Record<OriginalAudioMode, string> = {
  keep: 'opt.original-audio.keep',
  'replace-vocals': 'opt.original-audio.replace-vocals',
  remove: 'opt.original-audio.remove',
};

export const RENDER_QUALITY_LABELS: Record<RenderQuality, string> = {
  auto: 'opt.render-quality.auto',
  quality: 'opt.render-quality.quality',
  fast: 'opt.render-quality.fast',
};

export const TIME_STRETCH_ENGINE_LABELS: Record<TimeStretchEngine, string> = {
  'ffmpeg-atempo': 'opt.time-stretch.ffmpeg-atempo',
  rubberband: 'opt.time-stretch.rubberband',
  auto: 'opt.time-stretch.auto',
};

/** Ducking presets (mirrors the wizard's `duckingOptions`). */
export const DUCKING_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: -6, label: 'opt.ducking.subtle' },
  { value: -12, label: 'opt.ducking.standard' },
  { value: -18, label: 'opt.ducking.strong' },
  { value: -24, label: 'opt.ducking.very-strong' },
];

/**
 * How loud the finished video is (ProjectSettings.outputLoudness), the
 * default first. The editor and New project offer the same three.
 */
export const OUTPUT_LOUDNESS_OPTIONS: ReadonlyArray<{ value: OutputLoudness; label: string }> = [
  { value: 'standard', label: 'opt.loudness.standard' },
  { value: 'louder', label: 'opt.loudness.louder' },
  { value: 'quieter', label: 'opt.loudness.quieter' },
];

/** Max speech-speed presets (mirrors the wizard's `speedOptions`). */
export const SPEED_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1.3, label: 'opt.speed.1-3' },
  { value: 1.6, label: 'opt.speed.1-6' },
  { value: 1.8, label: 'opt.speed.1-8' },
  { value: 2.0, label: 'opt.speed.2-0' },
];

/**
 * Map a TTS provider id to the `engine` param of GET /setup/voices so the editor
 * can list that engine's installed voices. Cloud / unknown providers return null
 * (no installed-voice list — the project's default voice is used).
 */
export function ttsEngineParam(
  providerId: string | undefined,
): 'piper' | 'neural-v2' | 'neural-v3' | 'omnivoice' | null {
  switch (providerId) {
    case 'piper-local':
      return 'piper';
    case 'omnivoice':
      return 'omnivoice';
    case 'neural-tts':
      return 'neural-v3';
    case 'neural-tts-v2':
      return 'neural-v2';
    default:
      return null;
  }
}

/**
 * The earliest pipeline stage that must re-run when a given setting changes.
 * Settings not listed don't by themselves require a re-dub (e.g. processingMode).
 *
 * A key here must name the step that CONSUMES it, not the step whose output it
 * resembles. `forcedAlignment` was mapped to 'alignment' because of the name,
 * but the runner reads it (and `diarize`) inside the STT step — so the
 * recommended "Re-dub from Align Timing" would reset alignment→render, leave
 * the completed STT step untouched with its artifacts in place, and the
 * WhisperX pass would never run: no speaker ids, unchanged word timings, and no
 * warning, because the runner's "engine not installed" warning lives inside the
 * skipped step too. `diarize`, `synthesisGrouping`, `roomTone` and
 * `reviewBeforeSynthesis` were missing entirely, so changing one recommended no
 * re-dub at all. None of the five is editable after creation in today's UI, so
 * no user could reach it — this is the trap removed before the next setting is
 * added to the editor.
 */
export const SETTING_AFFECTS_STEP: Partial<Record<keyof ProjectSettings, PipelineStepId>> = {
  sourceLanguage: 'stt',
  sttProviderId: 'stt',
  sttModel: 'stt',
  forcedAlignment: 'stt',
  diarize: 'stt',
  diarizeSpeakers: 'stt',
  transcriptSpotCheck: 'stt',
  subtitleCoverageCheck: 'stt',
  useBurnedInSubtitles: 'stt',
  stopAtAdTail: 'stt',
  targetLanguage: 'translation',
  translationProviderId: 'translation',
  autoFitOverflow: 'translation',
  refineProviderId: 'refine',
  reviewBeforeSynthesis: 'refine',
  holdFlaggedLines: 'refine',
  syncSubtitlesToVoice: 'alignment',
  ttsProviderId: 'tts',
  ttsVoiceId: 'tts',
  synthesisGrouping: 'tts',
  speakerVoices: 'tts',
  maxSpeedRatio: 'alignment',
  allowedOverflowMs: 'alignment',
  timeStretchEngine: 'alignment',
  includeOriginalBackgroundAudio: 'audio-mix',
  duckOriginalAudio: 'audio-mix',
  duckingLevelDb: 'audio-mix',
  originalAudioMode: 'audio-mix',
  roomTone: 'audio-mix',
  ttsGainDb: 'audio-mix',
  outputLoudness: 'audio-mix',
  renderQuality: 'render',
  subtitleExportMode: 'render',
  burnSubtitleStyle: 'render',
};

/**
 * Where burned-in subtitles sit (SubtitleStyle.position). `auto`, the
 * default, sits just above the video's own subtitles when the app found them
 * and they are not covered (claude-dubber, 2026-11-25).
 */
export const SUBTITLE_POSITIONS = ['auto', 'bottom', 'raised', 'top'] as const;
export type SubtitlePosition = (typeof SUBTITLE_POSITIONS)[number];
export const SUBTITLE_POSITION_LABELS: Record<SubtitlePosition, string> = {
  auto: 'opt.subtitle-position.auto',
  bottom: 'opt.subtitle-position.bottom',
  raised: 'opt.subtitle-position.raised',
  top: 'opt.subtitle-position.top',
};

/** The user-facing re-dub stages, earliest → latest (subset of pipeline steps). */
export const REDUB_STAGES: readonly PipelineStepId[] = [
  'stt',
  'translation',
  'refine',
  'tts',
  'alignment',
  'audio-mix',
  'render',
];

/**
 * Given the set of changed setting keys, the earliest stage that must re-run
 * (or null when nothing relevant changed). Used to recommend a "Re-dub from …".
 */
export function earliestStepForChanges(changedKeys: readonly (keyof ProjectSettings)[]): PipelineStepId | null {
  let best: number | null = null;
  for (const key of changedKeys) {
    const step = SETTING_AFFECTS_STEP[key];
    if (!step) continue;
    const idx = REDUB_STAGES.indexOf(step);
    if (idx >= 0 && (best === null || idx < best)) best = idx;
  }
  return best === null ? null : REDUB_STAGES[best];
}
