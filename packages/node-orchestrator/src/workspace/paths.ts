/**
 * Project workspace layout.
 *
 * Given the projects root and a project id, compute every path defined by the
 * VideoDubber workspace contract:
 *
 *   <projectsDir>/<project-id>/
 *     project.json
 *     pipeline.json
 *     input/original.<ext>
 *     audio/original.wav, original_16k_mono.wav, tts_segments/segment_XXXX.wav,
 *           tts_full.wav, final_mix.wav, speech_regions.json
 *     subtitles/source.json, source.srt, translated.json, translated.srt,
 *               translated.vtt, translated.aligned.json
 *     render/output.mp4
 *     logs/pipeline.log
 *     cache/waveform-original.json, filmstrip.jpg, filmstrip.json   (editor)
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** All resolved paths for a single project workspace. */
export interface WorkspacePaths {
  readonly root: string;
  readonly projectJson: string;
  readonly pipelineJson: string;

  readonly inputDir: string;
  /** Resolve the input video path for a given extension (without the dot). */
  inputVideo(ext: string): string;

  readonly audioDir: string;
  readonly originalWav: string;
  readonly original16kMonoWav: string;
  readonly ttsSegmentsDir: string;
  readonly ttsFullWav: string;
  readonly finalMixWav: string;
  /** What final_mix.wav was made from (pipeline/mixFingerprint.ts). */
  readonly finalMixInputsJson: string;
  /** Where the spoken greeting plays (branding/greetingPlanner.ts). */
  readonly greetingPlanJson: string;
  /** Synthesis-group plan (which cues were merged into one TTS utterance). */
  readonly synthesisGroupsJson: string;
  /** Where speech is in original_16k_mono.wav (cache; see pipeline/speechMap.ts). */
  readonly speechRegionsJson: string;
  /** Who speaks when in original_16k_mono.wav (cache; see pipeline/diarization.ts). */
  readonly diarizationJson: string;
  /** What the loop check found in the transcript and did (pipeline/loopRepair.ts). */
  readonly loopRangesJson: string;
  /** When the video's own subtitles are on screen (pipeline/subtitleCoverage.ts). */
  readonly subtitlePresenceJson: string;
  /** What each of them says, read from the picture (pipeline/burnedInTranscript.ts). */
  readonly subtitleOcrJson: string;
  /** What speech-to-text heard where those subtitles leave speech without a line (pipeline/burnedInTranscript.ts). */
  readonly subtitleGapsJson: string;
  /**
   * Speaker detection's finished 10-minute parts of long audio, one JSON each,
   * so a pause or a retry resumes at the first missing part
   * (providers/diarization/sherpaDiarizationProvider.ts).
   */
  readonly diarizationChunksDir: string;

  /** Scratch dir for chunked-STT clips + per-chunk transcript checkpoints. */
  readonly sttChunksDir: string;
  /** Path of a single STT chunk's clipped 16k-mono WAV (0-based index). */
  sttChunkWav(index: number): string;
  /** Path of a single STT chunk's transcript checkpoint JSON (0-based index). */
  sttChunkJson(index: number): string;

  readonly subtitlesDir: string;
  readonly sourceJson: string;
  readonly sourceSrt: string;
  readonly translatedJson: string;
  readonly translatedSrt: string;
  readonly translatedVtt: string;
  readonly translatedAlignedJson: string;
  /** The project's translation character sheet (cast/glossary/pronoun plan). */
  readonly translationContextJson: string;
  /**
   * The lines an unfinished translation step has done so far (its resume
   * point after a pause or a crash; pipeline/translationCheckpoint.ts).
   * Removed when the step finishes.
   */
  readonly translationCheckpointJson: string;
  /** The batches an unfinished review pass has done so far (same idea). */
  readonly refineCheckpointJson: string;
  /** Report of the optional review-and-refine pass (also its resume marker). */
  readonly refineReportJson: string;
  /** Per-cue subtitle timing overrides (voice-synced), applied to every sidecar
   * regeneration so an editor edit doesn't revert the sync. */
  readonly cueTimingJson: string;

  readonly renderDir: string;
  readonly outputMp4: string;

  readonly logsDir: string;
  readonly pipelineLog: string;

  /** Editor caches (derived from the input; safe to delete, rebuilt on demand). */
  readonly cacheDir: string;
  /** Cached waveform peaks of the original audio. */
  readonly waveformOriginalJson: string;
  /** Cached filmstrip sprite + its layout. */
  readonly filmstripJpg: string;
  readonly filmstripJson: string;
  /** Tempo-fitted dub clips for the editor preview (see renderFittedClip). */
  readonly fittedClipsDir: string;

  /** Resolve a single TTS segment WAV path from a numeric index (1-based). */
  ttsSegment(index: number): string;
}

/** Zero-pad a 1-based segment index to the canonical `0001` width-4 form. */
export function padSegmentIndex(index: number): string {
  return String(index).padStart(4, '0');
}

/**
 * Extract the numeric index from a canonical segment id (`seg_0001` -> 1).
 * Falls back to parsing any trailing digits; returns 0 if none are found.
 */
export function segmentIdToIndex(segmentId: string): number {
  const match = segmentId.match(/(\d+)\s*$/);
  if (!match) return 0;
  return Number.parseInt(match[1]!, 10);
}

/** Compute every workspace path for a project. Pure / no I/O. */
export function workspacePaths(projectsDir: string, projectId: string): WorkspacePaths {
  const root = path.join(projectsDir, projectId);
  const inputDir = path.join(root, 'input');
  const audioDir = path.join(root, 'audio');
  const ttsSegmentsDir = path.join(audioDir, 'tts_segments');
  const sttChunksDir = path.join(audioDir, 'stt_chunks');
  const subtitlesDir = path.join(root, 'subtitles');
  const renderDir = path.join(root, 'render');
  const logsDir = path.join(root, 'logs');
  const cacheDir = path.join(root, 'cache');

  return {
    root,
    projectJson: path.join(root, 'project.json'),
    pipelineJson: path.join(root, 'pipeline.json'),

    inputDir,
    inputVideo: (ext: string) => path.join(inputDir, `original.${ext.replace(/^\./, '')}`),

    audioDir,
    originalWav: path.join(audioDir, 'original.wav'),
    original16kMonoWav: path.join(audioDir, 'original_16k_mono.wav'),
    ttsSegmentsDir,
    ttsFullWav: path.join(audioDir, 'tts_full.wav'),
    finalMixWav: path.join(audioDir, 'final_mix.wav'),
    finalMixInputsJson: path.join(audioDir, 'final_mix.inputs.json'),
    greetingPlanJson: path.join(audioDir, 'greeting_plan.json'),
    synthesisGroupsJson: path.join(audioDir, 'synthesis_groups.json'),
    speechRegionsJson: path.join(audioDir, 'speech_regions.json'),
    diarizationJson: path.join(audioDir, 'diarization.json'),
    loopRangesJson: path.join(audioDir, 'loop_ranges.json'),
    subtitlePresenceJson: path.join(audioDir, 'subtitle_presence.json'),
    subtitleOcrJson: path.join(audioDir, 'subtitle_ocr.json'),
    subtitleGapsJson: path.join(audioDir, 'subtitle_gaps.json'),
    diarizationChunksDir: path.join(audioDir, 'diarization-chunks'),

    sttChunksDir,
    sttChunkWav: (index: number) => path.join(sttChunksDir, `chunk_${padSegmentIndex(index)}.wav`),
    sttChunkJson: (index: number) => path.join(sttChunksDir, `chunk_${padSegmentIndex(index)}.json`),

    subtitlesDir,
    sourceJson: path.join(subtitlesDir, 'source.json'),
    sourceSrt: path.join(subtitlesDir, 'source.srt'),
    translatedJson: path.join(subtitlesDir, 'translated.json'),
    translatedSrt: path.join(subtitlesDir, 'translated.srt'),
    translatedVtt: path.join(subtitlesDir, 'translated.vtt'),
    translatedAlignedJson: path.join(subtitlesDir, 'translated.aligned.json'),
    translationContextJson: path.join(subtitlesDir, 'translation_context.json'),
    translationCheckpointJson: path.join(subtitlesDir, 'translation.partial.json'),
    refineCheckpointJson: path.join(subtitlesDir, 'refine.partial.json'),
    refineReportJson: path.join(subtitlesDir, 'refine_report.json'),
    cueTimingJson: path.join(subtitlesDir, 'cue_timing.json'),

    renderDir,
    outputMp4: path.join(renderDir, 'output.mp4'),

    logsDir,
    pipelineLog: path.join(logsDir, 'pipeline.log'),

    cacheDir,
    waveformOriginalJson: path.join(cacheDir, 'waveform-original.json'),
    filmstripJpg: path.join(cacheDir, 'filmstrip.jpg'),
    filmstripJson: path.join(cacheDir, 'filmstrip.json'),
    fittedClipsDir: path.join(cacheDir, 'fitted'),

    ttsSegment: (index: number) => path.join(ttsSegmentsDir, `segment_${padSegmentIndex(index)}.wav`),
  };
}

/** Ensure all standard sub-directories of a project workspace exist. */
export async function ensureWorkspaceDirs(paths: WorkspacePaths): Promise<void> {
  await Promise.all([
    fs.mkdir(paths.root, { recursive: true }),
    fs.mkdir(paths.inputDir, { recursive: true }),
    fs.mkdir(paths.audioDir, { recursive: true }),
    fs.mkdir(paths.ttsSegmentsDir, { recursive: true }),
    fs.mkdir(paths.subtitlesDir, { recursive: true }),
    fs.mkdir(paths.renderDir, { recursive: true }),
    fs.mkdir(paths.logsDir, { recursive: true }),
  ]);
}

/** True if a file exists and is readable. */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size >= 0;
  } catch {
    return false;
  }
}

/** True if a file exists and is non-empty (used for resumability checks). */
export async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
