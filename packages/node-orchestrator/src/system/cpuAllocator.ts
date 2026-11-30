/**
 * The processor, shared between what runs at once. The user's rule
 * (2026-11-30): use the machine fully when it has room, and give a demanding
 * job what it needs, so nothing freezes and no output gets worse.
 *
 * The logical threads, less a reserve for the system, the app's window and
 * this backend, go first to the engines working now: a model running partly
 * on the processor, speech-to-text. Each takes the performance cores it runs
 * on. What is left is shared:
 * - An ffmpeg job (a mix, a render, an extraction) gets an even share of it
 *   between the light lane's slots, instead of every core.
 * - Two mixes or renders run at once only while no engine works anywhere.
 * - Speaker detection runs as many parts as fit in what the engines and the
 *   ffmpeg jobs leave.
 *
 * Two incidents set this. An uncapped render beside TranslateGemma 27B, partly
 * on the processor, slowed it to under a token a second (2026-11-24). Speaker
 * detection ran one part at a time on an idle 16-thread machine (2026-11-30).
 *
 * Measured on the user's PC (16 threads, 6 performance cores, projects on a
 * 2.5" hard disk; 2026-11-30, queue paused), and the figures stand:
 * - TranslateGemma 27B: 3.6 tokens/s alone, 2.2-2.4 beside any one other job
 *   (a render capped at 4, at 8 or not at all; one or two detection parts).
 *   They share memory and cores, so a smaller cap does not help it, and the
 *   job beside it still finishes instead of waiting hours behind it.
 * - A hardware-encoded render: 81-87 s on about 3.2 cores, capped or not; two
 *   at once 137 s against 168 s in turn. The cap matters for a software encode
 *   and where the engines leave few threads.
 * - Speaker detection in worker processes (vd_diarize/procpool.py): 1, 2 and 4
 *   parts at once made 0.54, 0.88 and 1.08 parts a minute; two beside the 27B
 *   model cost it what one did.
 * Pure.
 */

/** What runs on the processor now. */
export interface CpuLoad {
  /** The machine's logical threads (os.cpus()). */
  logicalThreads: number;
  /** The threads one working engine runs on: the performance cores (system/performanceCores.ts). */
  engineThreads: number;
  /** Engines working now: a dub in an engine step, not waiting for the card nor on the processor for the rest of it; an edit holding the card. */
  enginesWorking: number;
  /** ffmpeg jobs running now: the dubs in their extraction, mix or render. */
  ffmpegJobs: number;
}

/** Threads left to the system, the app's window and this backend (system/capacity.ts keeps the same two). */
export const SYSTEM_RESERVE_THREADS = 2;
/** An ffmpeg job never gets fewer: a render's decoding and its subtitles need two. */
export const MIN_FFMPEG_THREADS = 2;
/** One part of speaker detection: each pair of the engine's pool, in a worker process of its own, runs on three (vd_diarize/pool.py). */
export const SPEAKER_PART_THREADS = 3;
/** Mixes and renders at once at most: two capped ffmpeg jobs share the machine; a third would mostly wait on the disk. */
export const MAX_LIGHT_SLOTS = 2;
/** The threads an engine is assumed to run on while the performance cores are not known yet. */
export const DEFAULT_ENGINE_THREADS = 4;

/** The threads the working engines leave. */
export function threadsLeft(load: CpuLoad): number {
  return Math.max(0, load.logicalThreads - SYSTEM_RESERVE_THREADS - load.enginesWorking * load.engineThreads);
}

/**
 * Mixes and renders that may run at once: two while no engine works anywhere
 * and two capped jobs fit (the machine only mixes and renders: claude-dubber's
 * 62 re-renders went one by one, about 7.5 minutes each), else one. One under
 * memory pressure.
 */
export function lightSlots(load: CpuLoad, pressure: boolean): number {
  if (pressure || load.enginesWorking > 0) return 1;
  return threadsLeft(load) >= MAX_LIGHT_SLOTS * MIN_FFMPEG_THREADS * 2 ? MAX_LIGHT_SLOTS : 1;
}

/** The threads an ffmpeg job starting now may use: an even share of what the engines leave, between the light lane's slots. */
export function ffmpegThreads(load: CpuLoad, slots: number): number {
  return Math.max(MIN_FFMPEG_THREADS, Math.floor(threadsLeft(load) / Math.max(1, slots)));
}

/**
 * Parts of speaker detection at once: what the engines and the running ffmpeg
 * jobs leave, in parts of {@link SPEAKER_PART_THREADS}. One at least, and one
 * under memory pressure. The engine's pool caps it too.
 */
export function speakerParts(load: CpuLoad, slots: number, pressure: boolean): number {
  if (pressure) return 1;
  const left = threadsLeft(load) - load.ffmpegJobs * ffmpegThreads(load, slots);
  return Math.max(1, Math.floor(left / SPEAKER_PART_THREADS));
}

/** The pipeline steps whose engine works on the processor or the card. */
const ENGINE_STEPS: ReadonlySet<string> = new Set(['stt', 'translation', 'refine', 'tts', 'alignment']);
/** The steps that run ffmpeg over the whole video or audio. */
const FFMPEG_STEPS: ReadonlySet<string> = new Set(['extract-audio', 'audio-mix', 'render']);

/**
 * The load from what runs: each dub's step, whether it waits for the card or
 * works on the processor for the rest of its step (its own speaker detection:
 * what this allocates), and whether an edit or preview holds the card. Pure.
 */
export function cpuLoadOf(input: {
  logicalThreads: number;
  engineThreads: number | undefined;
  runs: readonly { projectId: string; step: string }[];
  waitingForCard: (projectId: string) => boolean;
  onProcessor: (projectId: string) => boolean;
  /** The card's holder when it is not a dub (an edit, a preview), else undefined. */
  otherCardHolder: string | undefined;
}): CpuLoad {
  let enginesWorking = input.otherCardHolder !== undefined ? 1 : 0;
  let ffmpegJobs = 0;
  for (const run of input.runs) {
    if (FFMPEG_STEPS.has(run.step)) ffmpegJobs += 1;
    else if (ENGINE_STEPS.has(run.step) && !input.waitingForCard(run.projectId) && !input.onProcessor(run.projectId)) enginesWorking += 1;
  }
  return {
    logicalThreads: input.logicalThreads,
    engineThreads: input.engineThreads ?? DEFAULT_ENGINE_THREADS,
    enginesWorking,
    ffmpegJobs,
  };
}
