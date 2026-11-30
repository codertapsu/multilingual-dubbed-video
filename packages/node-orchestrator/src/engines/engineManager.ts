/**
 * Runtime lifecycle for installed engine packs that run as local servers
 * (whisper.cpp's `whisper-server`, llama.cpp's `llama-server`, and the
 * uv-env Python workers for TTS/separation/alignment).
 *
 * Responsibilities:
 *   - Resolve an installed pack's server binary / entrypoint.
 *   - Start it on a free loopback port, wait for health, hand back a base URL.
 *   - Track running engines and stop them on demand / on shutdown.
 *   - **Sequential memory policy**: the dubbing pipeline runs one heavy phase at
 *     a time, so before starting a heavy engine the manager can unload other
 *     heavy engines (`withEngine(..., { exclusive: true })`). On big machines
 *     the caller can keep engines resident by not requesting exclusivity.
 *
 * The process launcher and the health probe are injectable so the policy +
 * lifecycle are unit-testable without real binaries.
 */
import { RotatingLog, engineLogFile, stampLines } from '../diagnostics/logFiles.js';
import { PRESSURE_FREE_RAM_SHARE } from '../diagnostics/health.js';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppErrorException } from '@videodubber/shared';
import type { EnginePackStore } from './enginePackStore.js';
import { findPack } from './enginePackCatalog.js';
import {
  currentEngineOwner,
  currentEngineSignal,
  currentLaneWaitReporter,
  type LaneWait,
  type LaneWaitReporter,
} from './engineOwner.js';
import { looksLikeVcRuntimeFailure, vcRuntimeError, type VcRuntimeState } from './vcRuntime.js';

/**
 * Directory holding the bundled first-party engine-pack worker source (e.g. the
 * `vd_tts_engine` package). The uv venv provides the heavy third-party deps; our
 * small server module is loaded from here via PYTHONPATH so it can be updated
 * with the app without reinstalling the venv. The packaged shell sets
 * VIDEODUBBER_ENGINE_SRC_DIR to the bundled location; a source build falls back
 * to `<repo>/workers/tts-engine-neural`.
 */
function engineSrcDir(): string {
  const fromEnv = process.env.VIDEODUBBER_ENGINE_SRC_DIR;
  if (fromEnv) return fromEnv;
  // This module lives at packages/node-orchestrator/{src,dist}/engines/.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../workers/tts-engine-neural');
}

/** Prepend `dir` to an existing PATH-style value (PYTHONPATH). */
function prependPath(dir: string, existing: string | undefined): string {
  return [dir, existing].filter(Boolean).join(path.delimiter);
}

/** Env for a VieNeu `vd_tts_engine` sidecar: bundled module on PYTHONPATH, the
 * model cache pinned to the pack dir, the variant (v2/v3) selector, and the
 * device: the GPU pack runs the PyTorch checkpoint on CUDA, everything else the
 * ONNX export on the CPU (vd_tts_engine/engine.py). */
function neuralTtsEnv(packDir: string, variant: 'v2' | 'v3' | 'v38', packId?: string): Record<string, string> {
  return {
    PYTHONPATH: prependPath(engineSrcDir(), process.env.PYTHONPATH),
    VD_PACK_DIR: packDir,
    HF_HOME: path.join(packDir, 'hf'),
    VIENEU_VARIANT: variant,
    VIENEU_DEVICE: packId && isGpuPack(packId) ? 'cuda' : 'cpu',
    // huggingface_hub >= 1.33 (2026-09-24) stores Xet files in a cache-wide
    // shared store, symlinking each repo's blobs into `<hub>/blobs/<2-hex>/`.
    // VieNeu's .onnx graphs and their external .data weights then resolve into
    // DIFFERENT directories and onnxruntime refuses them ("External data path
    // escapes model directory") — every fresh pack install since that release
    // could download the model but never load it. Opt out; the engine also
    // repairs caches written before this was set (vd_tts_engine/hfcache.py).
    HF_HUB_DISABLE_SHARED_BLOBS: '1',
  };
}

/** Env for a preset-voice ONNX engine served by `vd_tts_engine` (presets.py). */
function presetTtsEnv(packDir: string, adapter: 'zerotts' | 'kokoro' | 'supertonic'): Record<string, string> {
  return {
    PYTHONPATH: prependPath(engineSrcDir(), process.env.PYTHONPATH),
    VD_PACK_DIR: packDir,
    HF_HOME: path.join(packDir, 'hf'),
    VD_TTS_ADAPTER: adapter,
    // See neuralTtsEnv: the shared blob store splits .onnx files from their data.
    HF_HUB_DISABLE_SHARED_BLOBS: '1',
  };
}

/**
 * Source dir for the bundled `vd_omnivoice` engine worker (the OmniVoice pack's
 * counterpart to {@link engineSrcDir}). A source build (`npm run dev`) falls back
 * to `<repo>/workers/tts-engine-omnivoice`; a packaged build uses the bundled
 * engine-src dir (VIDEODUBBER_ENGINE_SRC_DIR), which must hold BOTH worker
 * packages (vd_tts_engine + vd_omnivoice) — see the engine-src bundling step.
 */
function omnivoiceSrcDir(): string {
  const fromEnv = process.env.VIDEODUBBER_ENGINE_SRC_DIR;
  if (fromEnv) return fromEnv;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../workers/tts-engine-omnivoice');
}

/**
 * Source dir for the bundled `vd_diarize` worker (speaker detection). A source
 * build falls back to `<repo>/workers/diarization-engine`; a packaged build uses
 * the bundled engine-src dir, which stage-engine-src.mjs fills with every
 * first-party engine package.
 */
function diarizeSrcDir(): string {
  const fromEnv = process.env.VIDEODUBBER_ENGINE_SRC_DIR;
  if (fromEnv) return fromEnv;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../workers/diarization-engine');
}

/**
 * Env for the `vd_diarize` sidecar: its module on PYTHONPATH, the pack dir
 * (where the pinned models were installed), and the performance cores as its
 * thread count: ONNX Runtime's own default is not to be trusted (it ran VieNeu
 * 5.4x slower than 2 threads), and Phase 0 measured diarization at 4 threads.
 */
function diarizeEnv(packDir: string, threads?: number): Record<string, string> {
  return {
    PYTHONPATH: prependPath(diarizeSrcDir(), process.env.PYTHONPATH),
    VD_PACK_DIR: packDir,
    ...(threads ? { VD_DIARIZE_THREADS: String(threads) } : {}),
  };
}

/**
 * Source dir for the bundled `vd_ocr` worker (reading burned-in subtitles): a
 * source build falls back to `<repo>/workers/ocr-engine`, a packaged build uses
 * the engine-src dir stage-engine-src.mjs fills.
 */
function ocrSrcDir(): string {
  const fromEnv = process.env.VIDEODUBBER_ENGINE_SRC_DIR;
  if (fromEnv) return fromEnv;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../workers/ocr-engine');
}

/** Env for the `vd_ocr` sidecar: its module on PYTHONPATH, and the performance cores as ONNX Runtime's threads (see diarizeEnv). */
function ocrEnv(packDir: string, threads?: number): Record<string, string> {
  return {
    PYTHONPATH: prependPath(ocrSrcDir(), process.env.PYTHONPATH),
    VD_PACK_DIR: packDir,
    ...(threads ? { VD_OCR_THREADS: String(threads) } : {}),
  };
}

/** Env for the OmniVoice `vd_omnivoice` sidecar: bundled module on PYTHONPATH,
 * the model cache pinned to the pack dir. */
function omnivoiceEnv(packDir: string): Record<string, string> {
  return {
    PYTHONPATH: prependPath(omnivoiceSrcDir(), process.env.PYTHONPATH),
    VD_PACK_DIR: packDir,
    HF_HOME: path.join(packDir, 'hf'),
  };
}

/** A running engine instance. */
/**
 * A preferred engine passed over for the next installed one: `busy` (another
 * owner held the GPU), `memory` (the card had too little free memory to
 * start it, even with more left free), `slow` (it said it was listening, or
 * was still loading, but did not answer in time), `ram` (it crashed starting,
 * twice, with the computer short of memory), `failed` (it would not start).
 */
export interface EngineFallback {
  packId: string;
  ownerId?: string;
  reason: 'busy' | 'memory' | 'slow' | 'ram' | 'failed';
  busyWith?: string;
}

export interface RunningEngine {
  packId: string;
  baseUrl: string;
  port: number;
  /** Per-launch bearer token the engine requires (see EngineLaunchSpec.apiKeyEnv). */
  apiKey?: string;
  /** The model file this instance was launched with (llama.cpp runtime). */
  model?: string;
  /** Kill the process. */
  stop: () => Promise<void>;
}

/** How to launch one engine pack's server. */
export interface EngineLaunchSpec {
  /** Candidate binary basenames to find inside the pack dir (binary packs). */
  binaryNames?: string[];
  /** Python module to run for uv-env packs (via `<venv>/bin/python -m <module>`). */
  pythonModule?: string;
  /**
   * Build argv given the resolved executable, port, pack dir, and (for the
   * local-llm runtime) the absolute path of the GGUF model to load.
   */
  args: (ctx: { exe: string; port: number; packDir: string; model?: string; threads?: number; headroomMiB?: number }) => string[];
  /** Extra environment for the child. */
  env?: (ctx: { port: number; packDir: string; packId: string; threads?: number }) => Record<string, string>;
  /** Health URL builder; polled until it resolves ok. */
  healthPath?: string;
  /** Whether this engine is "heavy" (subject to the exclusive unload policy). */
  heavy?: boolean;
  /**
   * The engine fits its GPU share to the free graphics memory at load, leaving
   * `headroomMiB` free (llama.cpp's fitter, `-fitt`). One that runs out of
   * memory starting can be tried again with more left free: fewer layers on
   * the card (ensureRunningFirstUsable).
   */
  fitsFreeMemory?: boolean;
  /**
   * Env var through which the engine accepts an API key. When set, every
   * launch gets a fresh random key (passed in the ENVIRONMENT, not argv, so it
   * never shows up in `ps`) and callers must send it — see authHeaders().
   */
  apiKeyEnv?: string;
}

/** Graphics memory llama.cpp's fitter leaves free (`-fitt`; its own default is 1 GiB, see below). */
const DEFAULT_GPU_HEADROOM_MIB = 512;
/**
 * ...and on the one more try after running out of memory at start. On an
 * 8 GB RTX 3050, TranslateGemma 27B fitted with 512 MiB free, then could
 * not allocate its 220.83 MiB compute buffers (claude-dubber, 2026-11-27):
 * a gigabyte more left free is fewer layers on the card, and a start.
 */
export const RETRY_GPU_HEADROOM_MIB = 1536;
/** No more than this is ever left free: past it, the next installed runtime runs instead. */
const MAX_GPU_HEADROOM_MIB = 4096;

/**
 * Whether an engine's output says the GRAPHICS card ran out of memory
 * (CUDA, Vulkan, PyTorch), not the computer: a full card is not a broken
 * install, and reinstalling cannot help. Pure.
 */
export function looksLikeGpuOutOfMemory(output: string): boolean {
  return (
    /cudaMalloc[^\n]*out of memory|CUDA (?:error: )?out of memory|CUDA_ERROR_OUT_OF_MEMORY|cudaErrorMemoryAllocation/i.test(output) ||
    /ErrorOutOfDeviceMemory|Device memory allocation of size \d+ failed|failed to allocate (?:CUDA|Vulkan|Metal|ROCm)\w* buffer/i.test(output)
  );
}

/** Start failures that were the graphics card's memory (looksLikeGpuOutOfMemory), for the fallback. */
const outOfGpuMemory = new WeakSet<object>();

/** Start failures that were a wait that ran out on an engine that was up or still loading: slow, not broken. */
const startTimedOut = new WeakSet<object>();

/**
 * Start failures that were a crash while the computer was short of memory:
 * tried once more (ensureRunning), never written off. whisper.cpp's CUDA
 * build exited 0xC0000409 setting up its state with 3 GB of 32 free, and the
 * next start a second later worked (claude-dubber, 2026-11-30).
 */
const startedShortOfRam = new WeakSet<object>();

/** Under this share of the computer's memory free, a crash at start is the memory's (diagnostics/health.ts counts pressure from it). */
export const LOW_RAM_SHARE = PRESSURE_FREE_RAM_SHARE;
const RAM_RETRY_DELAY_MS = 3000;

/**
 * Whether an engine's output says its server is up: llama-server
 * ("server_on_li: listening on http://…"), whisper-server ("whisper server
 * listening at"), uvicorn ("Uvicorn running on"). Pure.
 */
export function engineSaysListening(output: string): boolean {
  return /listening (?:on|at) https?:\/\/|Uvicorn running on https?:\/\//i.test(output);
}

/** The health probe's own timeout once the wait is over: one last, patient look. */
const LAST_PROBE_TIMEOUT_MS = 10_000;
/** However the engine looks, a start never waits longer than this. */
const MAX_START_WAIT_MS = 10 * 60_000;

/**
 * Wait for a starting engine to answer its health probe. The wait ends at
 * once when it crashes. Otherwise it runs `timeoutMs` past the LATER of its
 * start, its last output line and its own "listening" line (an engine still
 * loading a model is alive), up to {@link MAX_START_WAIT_MS}, then gives it
 * one last probe with a longer timeout.
 *
 * TranslateGemma 27B was loaded and listening 23 s into its start, but the
 * backend's event loop was frozen for 15.8 s and then 8.2 s, so the probes
 * hardly ran: the 60-s wait ran out on a ready engine, which was killed
 * and written off for the rest of the session (2026-11-29 13:14:03Z). Pure
 * apart from what it is given.
 */
export async function waitForEngineReady(opts: {
  probe: (timeoutMs?: number) => Promise<boolean>;
  crashed: () => boolean;
  /** When the engine last wrote output, and when it said it was listening (ms since epoch). */
  lastOutputAt: () => number;
  listeningAt: () => number | undefined;
  timeoutMs: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const hardEnd = started + Math.max(opts.timeoutMs, MAX_START_WAIT_MS);
  const deadline = (): number =>
    Math.min(hardEnd, Math.max(started, opts.lastOutputAt(), opts.listeningAt() ?? 0) + opts.timeoutMs);
  for (;;) {
    if (opts.crashed()) return false;
    if (await opts.probe().catch(() => false)) return true;
    if (opts.crashed()) return false;
    if (now() >= deadline()) {
      // Output that arrived while the loop was busy is read before deciding.
      await sleep(0);
      if (now() < deadline()) continue;
      return !opts.crashed() && (await opts.probe(LAST_PROBE_TIMEOUT_MS).catch(() => false)) && !opts.crashed();
    }
    await sleep(opts.intervalMs ?? 500);
  }
}

/** Built-in launch specs per provider/pack. */
export const ENGINE_LAUNCH_SPECS: Record<string, EngineLaunchSpec> = {
  'whisper-cpp': {
    binaryNames: ['whisper-server', 'whisper-server.exe'],
    // The ggml model lives in a SEPARATE `whisper-cpp-model` pack, chosen by the
    // project's speech model; the provider resolves it (resolveWhisperCppModel)
    // and threads it in as `model`. This spec used to pass no `-m` at all, and
    // whisper-server then loads its compiled-in default
    // `models/ggml-base.en.bin` from its working directory, which never exists:
    // every whisper.cpp transcription since 0.3.0 failed that way.
    //
    // Measured on an RTX 3050 (a 10-minute Chinese chunk, large-v3-turbo):
    //   `-l auto`  whisper-server's default language is `en`, so a project left
    //              to auto-detect was transcribed as English. Requests still
    //              send the project's language when it has one.
    //   `-bs 5`    beam search, faster-whisper's default decoding: 16.0 s
    //              against 14.7 s greedy, and it gets proper nouns greedy
    //              missed ("青丘", where greedy wrote "青秋").
    // Deliberately NOT passed: `--vad` (both VAD settings tried left the long
    // spans and garbled names, "托哥" for "猴哥") and `-sns` (it produced a
    // Russian hallucination in a Chinese fight scene).
    // `-t`: the performance cores (system/performanceCores.ts); whisper-server
    // otherwise uses 4 threads on every machine.
    args: ({ port, model, threads }) => [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--inference-path',
      '/inference',
      '-l',
      'auto',
      '-bs',
      '5',
      ...(threads ? ['-t', String(threads)] : []),
      ...(model ? ['-m', model] : []),
    ],
    healthPath: '/',
    heavy: true,
  },
  'local-llm': {
    binaryNames: ['llama-server', 'llama-server.exe'],
    // The GGUF lives in a SEPARATE `local-llm-model` pack; the registry resolves
    // its path (resolveLocalLlmModelPath) and threads it in as `model`, so
    // llama-server loads it with `-m`. Without an installed model pack the
    // provider throws ENGINE_PACK_MISSING before we get here, so `model` is set
    // in practice.
    //
    // GPU OFFLOAD IS DELIBERATELY NOT SET. llama.cpp defaults `n_gpu_layers` to
    // -1 = "auto" (common/common.h) and fits it to *free device memory* at load
    // (`common_fit_params`, on by default). We used to force `-ngl 999` ("put
    // every layer on the GPU"), which DISABLES that fitting — on a 4 GB card
    // loading a 12B Q4 the server aborted outright:
    //   common_fit_params: failed to fit params to free device memory:
    //     n_gpu_layers already set by user to 999, abort
    //   ggml_vulkan: Device memory allocation of size 1058781184 failed
    // and the engine never became healthy. Leaving it unset offloads as many
    // layers as actually fit — full offload on a big GPU or Apple Silicon,
    // partial on a small one — instead of failing. (Every llama.cpp build this
    // catalog has pinned — b9581, b9592, b12110 — defaults to auto: common.h
    // `n_gpu_layers = -1`, `fit_params = true`, 1 GiB `fit_params_target`.)
    //
    // The context is protected by passing `-c 8192` EXPLICITLY: the fitter only
    // reduces n_ctx when the user left it at 0 (fit.cpp — `if (cparams->n_ctx ==
    // 0)`, else "context size set by user -> no change"). So its only remaining
    // lever is GPU layers, which is exactly the trade we want — speed, never a
    // silently truncated batch. (`-fitc` would be inert here for the same
    // reason, so we don't pass it.)
    //
    // `-fitt 512` halves the fitter's per-device safety margin, which defaults
    // to 1 GiB (common.h `fit_params_target`). At the default, a GPU that fits
    // the model with less than 1 GiB to spare gets layers demoted to CPU even
    // though `-ngl 999` used to offload it fully — a silent slowdown for
    // existing users on e.g. a 10 GB card. Our heavy-engine policy unloads other
    // engines first, so half a gigabyte of headroom is enough. When it is not
    // (another program on the card, or the fitter's estimate short), a start
    // that runs out of graphics memory is tried once more with
    // RETRY_GPU_HEADROOM_MIB left free (ensureRunningFirstUsable).
    // `--no-jinja`: TranslateGemma's embedded Jinja chat template is too complex
    // for llama.cpp's parser, which ABORTS the server at model-load ("chat
    // template parsing error … exiting due to model loading error") before it
    // ever serves a request. We don't need that template anyway — the provider
    // drives the raw `/completion` endpoint with its own Gemma-turn prompt — so
    // we disable Jinja outright (this is exactly what the server's own error
    // message recommends). Without it the engine never becomes healthy.
    args: ({ port, model, headroomMiB }) => [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '-c',
      '8192',
      '-fitt',
      String(headroomMiB ?? DEFAULT_GPU_HEADROOM_MIB),
      '--no-jinja',
      // ...but --no-jinja alone is not enough. llama-server still initialises a
      // chat template at startup, and with jinja off it falls back to a LEGACY
      // path that only knows a fixed set of templates. Gemma 4's new
      // <|turn>/<turn|> grammar is not one of them, so the server aborts before
      // serving anything:
      //   init: chat template parsing error: this custom template is not supported
      //   init: please consider disabling jinja via --no-jinja, or use a custom
      //         chat template via --chat-template
      // We never call the chat endpoint — the provider drives /completion and
      // renders turns itself (see localLlmTranslationProvider) — so any template
      // that parses will do. chatml is the one the server's own error suggests.
      '--chat-template',
      'chatml',
      ...(model ? ['-m', model] : []),
    ],
    // llama-server allows every CORS origin by default, so ANY web page open in
    // the user's browser could drive this local model — read its answers, or
    // just burn the machine's GPU. 'localhost' reflects loopback origins only;
    // the orchestrator itself calls server-side (no Origin header at all).
    //
    // It goes in the ENVIRONMENT, not argv, on purpose. `--cors-origins` does
    // not exist in b9592, and an installed pack is upgraded only when its user
    // clicks Update in Settings → Engines, so on every machine still running the old binary the
    // flag would abort startup ("invalid argument") and take local translation
    // down with it. llama-server reads LLAMA_ARG_CORS_ORIGINS where the option
    // exists and older builds never look at it; the key below is what actually
    // keeps a web page out, on every build (LLAMA_API_KEY and the public /health
    // are both in b9592 too).
    // LLAMA_ARG_THREADS, for the same reason in the environment: the
    // performance cores (system/performanceCores.ts). On Windows llama.cpp
    // otherwise takes every physical core, E-cores included. Measured on an
    // i5-13400F + RTX 3050 (2026-11-17): 6 threads ran a part-offloaded 12B and
    // the 26B-A4B at the same speed as llama.cpp's 10 (8.8 vs 8.6, 24.1 vs 24.5
    // tokens/s), so this is not a speed-up here; it keeps llama.cpp off the
    // E-cores, which the overlapping dub's mix and render can use.
    env: ({ threads }) => ({
      LLAMA_ARG_CORS_ORIGINS: 'localhost',
      ...(threads ? { LLAMA_ARG_THREADS: String(threads) } : {}),
    }),
    healthPath: '/health',
    heavy: true,
    // ...and requests without the per-launch key are refused (401) before any
    // work happens. /health stays public, so readiness polling is unchanged.
    apiKeyEnv: 'LLAMA_API_KEY',
    fitsFreeMemory: true,
  },
  // Both VieNeu variants run the same bundled `vd_tts_engine` server; the venv
  // (per pack) supplies the deps, PYTHONPATH supplies our module, HF_HOME points
  // model downloads into the pack dir, and VIENEU_VARIANT picks v2 vs v3.
  'neural-tts': {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir, packId }) => neuralTtsEnv(packDir, 'v3', packId),
    healthPath: '/health',
    // The CPU pack is light. The GPU pack (tts-neural-cuda) is heavy anyway:
    // isHeavyPack() counts every CUDA pack, since it holds VRAM.
    heavy: false,
  },
  'neural-tts-v2': {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir }) => neuralTtsEnv(packDir, 'v2'),
    healthPath: '/health',
    heavy: false,
  },
  // VieNeu v3-Turbo through SDK 3.8 (tts-vieneu / tts-vieneu-cuda): the same
  // server, its 3.8 adapter (vd_tts_engine/engine38.py) chosen by the variant.
  'vieneu-tts': {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir, packId }) => neuralTtsEnv(packDir, 'v38', packId),
    healthPath: '/health',
    heavy: false,
  },
  // The preset-voice ONNX engines: the same server, the adapter named by
  // VD_TTS_ADAPTER. Light CPU engines (0.7-3 GB of RAM while speaking).
  zerotts: {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir }) => presetTtsEnv(packDir, 'zerotts'),
    healthPath: '/health',
    heavy: false,
  },
  kokoro: {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir }) => presetTtsEnv(packDir, 'kokoro'),
    healthPath: '/health',
    heavy: false,
  },
  supertonic: {
    pythonModule: 'vd_tts_engine',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir }) => presetTtsEnv(packDir, 'supertonic'),
    healthPath: '/health',
    heavy: false,
  },
  // OmniVoice (Apple Silicon / PyTorch MPS) — same bundled-server pattern as
  // VieNeu: the venv supplies torch + omnivoice, PYTHONPATH supplies our
  // `vd_omnivoice` module, HF_HOME points model downloads into the pack dir.
  // Marked heavy (a ~0.8B model resident on the GPU) so the sequential-memory
  // policy can unload it for other phases.
  omnivoice: {
    pythonModule: 'vd_omnivoice',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir }) => omnivoiceEnv(packDir),
    healthPath: '/health',
    heavy: true,
  },
  // LibreTranslate: a self-hosted Flask server launched via its `libretranslate`
  // console script (no `python -m` entrypoint). Headless (--disable-web-ui) and
  // WITHOUT --update-models, so it serves only the Argos packs already installed
  // on the machine (shared default data dir) — mirroring the Argos provider.
  libretranslate: {
    binaryNames: ['libretranslate', 'libretranslate.exe'],
    args: ({ port }) => ['--host', '127.0.0.1', '--port', String(port), '--disable-web-ui'],
    healthPath: '/languages',
    heavy: true,
  },
  // Speaker detection (diarization-sherpa): CPU only, so light: it never takes
  // the heavy lane from a voice or a model. Each part it runs at once is a
  // worker process of up to ~700 MB, stopped after 5 idle minutes
  // (vd_diarize/procpool.py).
  'speaker-diarization': {
    pythonModule: 'vd_diarize',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir, threads }) => diarizeEnv(packDir, threads),
    healthPath: '/health',
    heavy: false,
  },
  // Reading burned-in subtitles (ocr-rapid): CPU only, a few hundred MB, light.
  'subtitle-ocr': {
    pythonModule: 'vd_ocr',
    args: ({ port }) => ['--port', String(port)],
    env: ({ packDir, threads }) => ocrEnv(packDir, threads),
    healthPath: '/health',
    heavy: false,
  },
  // audio.cpp (the audiocpp-* runtime packs). Vocal separation runs its
  // command-line tool instead (providers/separation/audioCppSeparationProvider.ts);
  // this server is for models served over HTTP, which a provider lists in the
  // pack's server.json before starting it.
  'audio-cpp': {
    binaryNames: ['audiocpp_server', 'audiocpp_server.exe'],
    args: ({ port, packDir }) => ['--config', path.join(packDir, 'server.json'), '--host', '127.0.0.1', '--port', String(port), '--no-ui'],
    healthPath: '/health',
    heavy: true,
  },
  'audio-separator': {
    pythonModule: 'vd_separator',
    args: ({ port }) => ['--port', String(port)],
    healthPath: '/health',
    heavy: true,
  },
  whisperx: {
    pythonModule: 'vd_whisperx',
    args: ({ port }) => ['--port', String(port)],
    healthPath: '/health',
    heavy: true,
  },
};

/**
 * True when an engine FAMILY (a provider's `requiresEnginePack`, which is the
 * key of {@link ENGINE_LAUNCH_SPECS}) runs as a "heavy" engine — one that the
 * sequential-memory policy unloads others for. Exported so the run scheduler
 * classifies workloads from the same table the launcher uses, and the two can
 * never drift apart.
 */
export function isHeavyEngineFamily(family: string | undefined): boolean {
  return family !== undefined && ENGINE_LAUNCH_SPECS[family]?.heavy === true;
}

/** A pack that runs on an NVIDIA GPU (and so holds VRAM while it is up). */
export function isGpuPack(packId: string): boolean {
  return findPack(packId)?.accel === 'cuda';
}

/**
 * Heavy at the PACK level: its family's spec says so, or it lives on the GPU.
 *
 * VieNeu has a light CPU pack and a GPU pack under one launch spec. The GPU one
 * must count as heavy: loaded next to a resident llama.cpp on an 8 GB card, one
 * of the two runs out of VRAM, and that surfaces as a crash mid-run (or, for the
 * voice, as silent lines), never as "out of memory".
 */
export function isHeavyPack(packId: string, family: string): boolean {
  return ENGINE_LAUNCH_SPECS[family]?.heavy === true || isGpuPack(packId);
}

/** Owner recorded for heavy work that runs outside any {@link withEngineOwner}. */
const ANONYMOUS_OWNER = 'anonymous';

/**
 * How long an anonymous claim on the heavy lane lasts after its last engine
 * acquisition. Anonymous work has no end to hook: a voice preview once left
 * the lane "anonymous" until the app was restarted, and the queue held every
 * GPU dub behind a phantom "another dub" (field report B5, 2026-11-20).
 */
export const ANONYMOUS_LANE_LEASE_MS = 5 * 60_000;

/** Injectable seams (tests provide fakes). */
export interface EngineManagerDeps {
  store: EnginePackStore;
  /** Spawn a process; defaults to node:child_process spawn. */
  spawnImpl?: (cmd: string, args: string[], env: Record<string, string>) => ChildProcess;
  /** Probe a health URL; resolves true when ready. Default: HTTP GET 200. */
  healthProbe?: (url: string, timeoutMs?: number) => Promise<boolean>;
  /** Allocate a free port. Default: ephemeral via net. */
  allocatePort?: () => Promise<number>;
  /** Logger. */
  logger?: { info: (m: string) => void; warn: (m: string) => void };
  /** Health-wait timeout (ms). */
  startTimeoutMs?: number;
  /** The share of the computer's memory free now; default os.freemem() / os.totalmem(). */
  freeRamShare?: () => number;
  /** How long a start that crashed short of memory waits before its one more try (ms); default 3 s. */
  ramRetryDelayMs?: number;
  /**
   * Windows: the Microsoft Visual C++ runtime's state (vcRuntime.ts), consulted only
   * when an engine dies at start the way a missing runtime makes it die. Wired in
   * production; tests that do not set it never touch the registry.
   */
  vcRuntimeState?: () => Promise<VcRuntimeState>;
  /**
   * How many threads CPU-bound engines should use (the performance cores, see
   * system/performanceCores.ts); undefined leaves each engine's own default.
   */
  cpuThreads?: () => Promise<number | undefined>;
  /**
   * A preferred engine was passed over for the next installed one (the CPU
   * build, usually): because the GPU was busy with another owner, or because it
   * would not start. The owner is the run (project id) or editor action.
   */
  onFallback?: (info: EngineFallback) => void;
  /**
   * `<config>/logs`: each engine's stderr goes to `engines/<pack>.log` there
   * (diagnostics/logFiles.ts), so an engine that fails mid-request leaves its
   * traceback. Absent (tests): kept in memory only, as before.
   */
  logsDir?: string;
}

/** One owner waiting for the heavy lane (lane sharing, ensureRunning). */
interface LaneWaiter {
  owner: string;
  /** The pack it will start, and its model: a waiter whose engine is still loaded may go first (no reload). */
  packId: string;
  model?: string;
  since: number;
  /** Times another waiter went ahead of it for a loaded engine; at {@link MAX_LANE_SKIPS} it goes first. */
  skipped: number;
  grant: () => void;
  refuse: (err: unknown) => void;
  /** Shows the wait in the dub's step ("Waiting for the graphics card"); set by its step. */
  report?: LaneWaitReporter;
  /** The wait has been shown, so its end is shown too. */
  reported?: boolean;
  /** What it was last shown to wait for, so the same is not shown twice. */
  lastWait?: string;
}

/** A waiter is passed over for one whose engine is already loaded at most this often. */
export const MAX_LANE_SKIPS = 2;
/** How often waiters look for a lane whose holder is gone (ms). */
const LANE_CHECK_MS = 5000;

export class EngineManager {
  private readonly running = new Map<string, RunningEngine>();
  /** Owner currently holding the exclusive heavy-engine lane (see engineOwner.ts). */
  private heavyOwner: string | undefined;
  /** When the holder last acquired an engine on the lane (an anonymous claim's lease). */
  private heavyClaimedAt = 0;
  /**
   * Whether an owner still exists (a live run, an editor action, a preview):
   * set by the orchestrator, which knows them. A lane whose owner is gone is
   * free, whatever forgot to release it.
   */
  private ownerAlive: ((owner: string) => boolean) | undefined;
  /**
   * Whether an owner may take the lane while it is FREE: undefined, or the
   * app that holds the graphics card (scheduler/gpuHolds.ts). Set by the
   * orchestrator. The owner already holding the lane keeps it.
   */
  private laneGate: ((owner: string) => { by: string } | undefined) | undefined;
  /** Who the gate last refused the lane for, so a CPU fallback can say who held the card. */
  private gatedBy: string | undefined;
  /**
   * Which owners WAIT for a busy lane instead of being refused (set by the
   * orchestrator: its dubs). A dub refused the lane used to run that step on
   * the next installed runtime, usually the CPU build: the same model, many
   * times slower (TranslateGemma 27B), or, with lane sharing, never at all
   * on the card it waited for.
   */
  private laneWaits: ((owner: string) => boolean) | undefined;
  /**
   * The waiters' order (set by the orchestrator: the order its runs started
   * in, which is the queue's: a series' parts in their order). Lower first;
   * unranked owners after, by when they began to wait.
   */
  private laneOrder: ((owner: string) => number | undefined) | undefined;
  /** Owners waiting for the lane, in the order they began to wait ({@link grantLane} picks among them). */
  private readonly laneQueue: LaneWaiter[] = [];
  /** Owners that have held the lane since the orchestrator last forgot them (a GPU hold lets them keep using it). */
  private readonly heldOnce = new Set<string>();
  /** While owners wait: looks again for a lane whose holder is gone (a lease, an editor action that ended). */
  private laneTimer: ReturnType<typeof setInterval> | undefined;
  /** Packs that failed to start in this session (see ensureRunningFirstUsable). */
  private readonly unusablePacks = new Set<string>();
  /**
   * Graphics memory to leave free (MiB) for packs that ran out of it starting
   * in this session (fitsFreeMemory): later starts begin there instead of
   * failing the same way first.
   */
  private readonly headroomMiB = new Map<string, number>();
  /** In-flight starts per pack, so concurrent calls share one spawn. */
  private readonly starting = new Map<string, Promise<string>>();
  /** The model each in-flight start loads. */
  private readonly startingModel = new Map<string, string | undefined>();

  constructor(private readonly deps: EngineManagerDeps) {}

  /** The owner holding the heavy lane, if any (for scheduler/UI messaging). */
  heavyLaneOwner(): string | undefined {
    this.releaseStaleLane();
    return this.heavyOwner;
  }

  /** Tell the manager how to know whether a lane owner still exists (Orchestrator). */
  setOwnerLiveness(alive: (owner: string) => boolean): void {
    this.ownerAlive = alive;
  }

  /** Tell the manager who may take a free lane while another app holds the card (Orchestrator). */
  setLaneGate(gate: (owner: string) => { by: string } | undefined): void {
    this.laneGate = gate;
  }

  /** Tell the manager which owners wait for a busy lane instead of being refused (Orchestrator: its dubs). */
  setLaneWaiting(waits: (owner: string) => boolean, order?: (owner: string) => number | undefined): void {
    this.laneWaits = waits;
    this.laneOrder = order;
  }

  /** Whether `owner` has held the lane since it was last forgotten (a dub keeps using the card through a GPU hold). */
  hasHeldLane(owner: string): boolean {
    return this.heldOnce.has(owner);
  }

  /**
   * Forget an owner whose work has ended (a dub's run): it no longer counts
   * as having held the lane, nothing of it waits for the lane any more, and
   * a lane it still holds goes to the next waiter.
   */
  forgetOwner(owner: string): void {
    this.heldOnce.delete(owner);
    for (const w of this.laneQueue.filter((x) => x.owner === owner)) {
      this.dropWaiter(w);
      w.refuse(new AppErrorException('ENGINE_BUSY', 'The work that waited for the graphics card has ended.'));
    }
    this.releaseHeavyLane(owner);
  }

  /** The owners waiting for the lane, oldest first, with what they wait to start (queue views). */
  laneWaiters(): { owner: string; packId: string; since: number }[] {
    return this.laneQueue.map((w) => ({ owner: w.owner, packId: w.packId, since: w.since }));
  }

  /** Look again for a waiter that may take a free lane: a GPU hold ended, say (Orchestrator). */
  retryLane(): void {
    this.releaseStaleLane();
    this.grantLane();
  }

  /**
   * Refuse a FREE lane to `owner` while another app holds the graphics card:
   * the same ENGINE_BUSY a dub holding it gives, so callers that move to the
   * next installed runtime (usually the CPU build) do, as they do today.
   */
  private checkLaneGate(owner: string, what: string): void {
    const gate = this.laneGate?.(owner);
    if (!gate) return;
    this.gatedBy = gate.by;
    throw new AppErrorException('ENGINE_BUSY', `${gate.by} is using the graphics card, so ${what} cannot start on it now.`);
  }

  /**
   * Free the lane when its holder is gone: an anonymous claim past its lease,
   * or an owner the orchestrator no longer knows (a run that ended, an editor
   * action or preview that finished without releasing). The engines stay up.
   */
  private releaseStaleLane(now = Date.now()): void {
    const owner = this.heavyOwner;
    if (owner === undefined) return;
    const alive = owner === ANONYMOUS_OWNER ? now - this.heavyClaimedAt < ANONYMOUS_LANE_LEASE_MS : (this.ownerAlive?.(owner) ?? true);
    if (alive) return;
    this.heavyOwner = undefined;
    this.deps.logger?.info(`Released the GPU lane held by "${owner}": that work has ended.`);
    this.grantLane();
  }

  private takeLane(owner: string): void {
    this.heavyOwner = owner;
    this.heavyClaimedAt = Date.now();
    this.heldOnce.add(owner);
  }

  /**
   * Wait until the lane is `owner`'s (a dub, with lane waiting on): in turn
   * behind the owners already waiting, and never while another app holds the
   * graphics card unless the gate lets this owner through (grantLane). Ends
   * with the lane held by `owner`, or throws once its run is paused or
   * stopped (its signal aborts): a paused dub never takes the card.
   */
  private waitForLane(owner: string, packId: string, model: string | undefined): Promise<void> {
    const signal = currentEngineSignal();
    if (signal?.aborted) return Promise.reject(new AppErrorException('CANCELLED', 'Pipeline run was cancelled.'));
    const report = currentLaneWaitReporter();
    return new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        signal?.removeEventListener('abort', onAbort);
        if (waiter.reported) waiter.report?.(undefined);
      };
      const waiter: LaneWaiter = {
        owner,
        packId,
        ...(model ? { model } : {}),
        since: Date.now(),
        skipped: 0,
        grant: () => {
          settle();
          resolve();
        },
        refuse: (err) => {
          settle();
          reject(err);
        },
        ...(report ? { report } : {}),
      };
      const onAbort = (): void => {
        this.dropWaiter(waiter);
        waiter.refuse(new AppErrorException('CANCELLED', 'Pipeline run was cancelled.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.laneQueue.push(waiter);
      this.grantLane();
      if (!this.laneQueue.includes(waiter)) return;
      const holder = this.heavyOwner;
      this.deps.logger?.info(
        `"${owner}" waits for the GPU lane to start "${packId}" (${holder ? `in use by "${holder}"` : `held by ${this.gatedBy ?? 'another program'}`}).`,
      );
      this.reportWait(waiter);
      this.watchLane();
    });
  }

  /** Show a waiter what it waits for now: the lane's holder, or the app holding the card. */
  private reportWait(waiter: LaneWaiter): void {
    if (!waiter.report) return;
    const wait: LaneWait = this.heavyOwner !== undefined ? { owner: this.heavyOwner } : this.gatedBy ? { app: this.gatedBy } : {};
    const said = `${wait.owner ?? ''}|${wait.app ?? ''}`;
    if (waiter.reported && waiter.lastWait === said) return;
    waiter.reported = true;
    waiter.lastWait = said;
    waiter.report(wait);
  }

  private dropWaiter(waiter: LaneWaiter): void {
    const i = this.laneQueue.indexOf(waiter);
    if (i >= 0) this.laneQueue.splice(i, 1);
    if (this.laneQueue.length === 0 && this.laneTimer) {
      clearInterval(this.laneTimer);
      this.laneTimer = undefined;
    }
  }

  /**
   * While owners wait, look now and then for a lane whose holder is gone: an
   * anonymous claim's lease running out, an editor action that ended without
   * a release. Nothing else would tell the waiters.
   */
  private watchLane(): void {
    if (this.laneTimer || this.laneQueue.length === 0) return;
    this.laneTimer = setInterval(() => {
      this.releaseStaleLane();
      this.grantLane();
    }, LANE_CHECK_MS);
    this.laneTimer.unref?.();
  }

  /**
   * Give a free lane to the next waiter the gate lets through: the first in
   * order (the dub that started first; else the one waiting longest), unless
   * another needs the engine that is still loaded (no unload and reload of a
   * 27B model between two dubs at the same step), which may go first at most
   * {@link MAX_LANE_SKIPS} times past the same waiter. Every waiter of the
   * chosen owner goes with it: they are the same dub.
   */
  private grantLane(): void {
    if (this.heavyOwner !== undefined || this.laneQueue.length === 0) return;
    const rank = (w: LaneWaiter): number => this.laneOrder?.(w.owner) ?? Number.POSITIVE_INFINITY;
    const open = this.laneQueue
      .filter((w) => {
        const gate = this.laneGate?.(w.owner);
        if (gate) this.gatedBy = gate.by;
        return !gate;
      })
      // Stable: within a rank, the order they began to wait in.
      .sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1));
    if (open.length === 0) {
      for (const w of this.laneQueue) this.reportWait(w);
      return;
    }
    const warm = (w: LaneWaiter): boolean => {
      const engine = this.running.get(w.packId);
      return engine !== undefined && (w.model === undefined || engine.model === w.model);
    };
    let next = open[0]!;
    if (!warm(next) && next.skipped < MAX_LANE_SKIPS) {
      const ready = open.find(warm);
      if (ready) {
        next.skipped += 1;
        next = ready;
      }
    }
    const owner = next.owner;
    this.takeLane(owner);
    const waited = Math.round((Date.now() - next.since) / 1000);
    for (const w of this.laneQueue.filter((x) => x.owner === owner)) {
      this.dropWaiter(w);
      w.grant();
    }
    this.deps.logger?.info(`The GPU lane goes to "${owner}", which waited ${waited} s for it.`);
    // The others now wait for this one.
    for (const w of this.laneQueue) this.reportWait(w);
  }

  /**
   * Release the heavy lane held by `ownerId` (no-op when someone else holds it,
   * so a late release can never free another owner's lane). The engines stay
   * resident — only the claim is dropped, so the next owner reuses a warm
   * engine when it happens to want the same one.
   */
  releaseHeavyLane(ownerId: string): void {
    if (this.heavyOwner !== ownerId) return;
    this.heavyOwner = undefined;
    this.grantLane();
  }

  /**
   * Claim the heavy lane for a one-shot job that is not a server (audio.cpp's
   * command-line separation): the same rules as a heavy exclusive start, so
   * another owner's lane is never taken (ENGINE_BUSY) and resident heavy
   * engines are unloaded first, freeing the graphics card's memory for it.
   * The owner releases the lane as for a server (releaseHeavyLane, or the
   * run's hand-over).
   */
  async claimForJob(label: string, ownerId?: string): Promise<void> {
    const owner = ownerId ?? currentEngineOwner() ?? ANONYMOUS_OWNER;
    this.releaseStaleLane();
    if (this.heavyOwner !== owner && this.laneWaits?.(owner) === true) {
      // A dub waits its turn for the card (see ensureRunning).
      await this.waitForLane(owner, label, undefined);
    } else {
      if (this.heavyOwner !== undefined && this.heavyOwner !== owner) {
        throw new AppErrorException('ENGINE_BUSY', `${label} needs the engines another dub is using (${this.heavyOwner}).`);
      }
      if (this.heavyOwner === undefined) this.checkLaneGate(owner, label);
    }
    this.takeLane(owner);
    await this.unloadHeavyExcept('');
  }

  /** Base URL of a running engine, or undefined. */
  baseUrl(packId: string): string | undefined {
    return this.running.get(packId)?.baseUrl;
  }

  /** Whether an engine is currently running. */
  isRunning(packId: string): boolean {
    return this.running.has(packId);
  }

  /** The engines running now (diagnostics). */
  runningPackIds(): string[] {
    return [...this.running.keys()];
  }

  /** The engines that failed to start in this session (diagnostics). */
  unusablePackIds(): string[] {
    return [...this.unusablePacks];
  }

  /**
   * Ensure a pack's server is running and return its base URL. Idempotent: a
   * second call returns the existing instance. When `exclusive` is set, other
   * *heavy* engines are stopped first to free RAM/VRAM for sequential phases.
   *
   * OWNERSHIP: a heavy+exclusive start claims the single heavy lane for the
   * calling context's owner ({@link withEngineOwner}). While a lane is held,
   * work belonging to ANY other owner is refused with ENGINE_BUSY instead of
   * silently unloading the holder's engine mid-request. Enforcing it here — at
   * the chokepoint — means a new call site added later is safe by default.
   */
  /**
   * Start the first pack in `packIds` that actually comes up.
   *
   * Preference order is best-accelerator-first, but "best" is a guess about the
   * machine: a CUDA build fails on a mismatched driver, and a GPU can be too
   * small for a given model. Without a fallback, INSTALLING a second runtime
   * makes the app strictly worse — the higher-ranked build wins selection, fails
   * to start, and takes the pipeline step with it, while a working build sits
   * unused. (A user hit exactly that: dubbing worked, installing the CUDA
   * runtime broke the Translate step, uninstalling it fixed things again.)
   *
   * A pack that fails is remembered for the session so later steps don't pay its
   * start-up timeout again. The LAST failure is rethrown when nothing works, so
   * the surfaced error still names a real cause.
   */
  async ensureRunningFirstUsable(
    packIds: readonly string[],
    opts: { exclusive?: boolean; model?: string; ownerId?: string } = {},
  ): Promise<string> {
    if (packIds.length === 0) {
      throw new AppErrorException('ENGINE_PACK_MISSING', 'No engine pack installed for this provider.');
    }
    const fresh = packIds.filter((id) => !this.unusablePacks.has(id));
    // All known-bad: try the preferred one anyway — a driver update or a freed
    // GPU may have fixed it since — rather than refusing outright.
    const order = fresh.length > 0 ? fresh : packIds;
    // A lane this call takes is let go only once a pack has failed for good
    // (below): released by the failed first try, it went straight to the
    // next dub waiting for the card, and the retry with more memory left
    // free waited for that dub's whole step.
    const owner = opts.ownerId ?? currentEngineOwner() ?? ANONYMOUS_OWNER;
    const heldBefore = this.heavyOwner === owner;
    let lastError: unknown;
    for (const packId of order) {
      try {
        return await this.ensureRunning(packId, { ...opts, keepLaneOnFailure: true });
      } catch (err) {
        lastError = err;
        // Paused while it waited for the card: that is a stop, not a broken
        // engine, and a paused dub starts nothing else.
        if (currentEngineSignal()?.aborted === true) {
          if (!heldBefore) this.releaseHeavyLane(owner);
          throw err;
        }
        // Out of graphics memory, by little: TranslateGemma 27B on an 8 GB card
        // was 220 MiB short (claude-dubber, 2026-11-27). An engine that fits
        // itself to the free memory gets one more try with more left free (fewer
        // layers on the card), and later starts this session begin there.
        if (outOfGpuMemory.has(err as object) && ENGINE_LAUNCH_SPECS[this.providerOf(packId)]?.fitsFreeMemory) {
          const used = this.headroomMiB.get(packId) ?? DEFAULT_GPU_HEADROOM_MIB;
          const room = Math.min(MAX_GPU_HEADROOM_MIB, Math.max(RETRY_GPU_HEADROOM_MIB, used + 1024));
          if (room > used) {
            this.headroomMiB.set(packId, room);
            this.deps.logger?.warn(
              `Engine pack "${packId}" ran out of graphics memory while starting; trying it once more with ${room} MiB left free (fewer layers on the card).`,
            );
            try {
              return await this.ensureRunning(packId, { ...opts, headroomMiB: room, keepLaneOnFailure: true });
            } catch (again) {
              lastError = again;
            }
          }
        }
        // This pack did not come up: a lane this call took goes to the next
        // waiter (a next pack that needs it takes it again).
        if (!heldBefore) this.releaseHeavyLane(owner);
        // Busy is not broken. Another dub holding the heavy lane (the GPU, say)
        // means "not now": fall through to the next pack for THIS call, but do
        // not write the pack off for the rest of the session. Neither is a card
        // too full to start it: the next step may find the room.
        const busy = lastError instanceof AppErrorException && lastError.code === 'ENGINE_BUSY';
        const memory = outOfGpuMemory.has(lastError as object);
        // Nor is an engine that was alive and only slow to answer: the CUDA
        // build, listening 23 s into its start, was written off for the rest
        // of the session because the backend's own stalls starved the probes,
        // and every later translation ran on Vulkan (2026-11-29 13:14:03Z).
        const slow = startTimedOut.has(lastError as object);
        // Nor one that crashed with the computer short of memory (tried twice by now).
        const ram = startedShortOfRam.has(lastError as object);
        if (!busy && !memory && !slow && !ram) this.unusablePacks.add(packId);
        if (order.length > 1) {
          // Busy is not broken: telling the user to reinstall a working GPU
          // engine because llama.cpp held the card (2026-11-21) sent them the
          // wrong way. Say which is which.
          const owner = opts.ownerId ?? currentEngineOwner();
          if (busy) {
            this.deps.logger?.info(
              `Engine pack "${packId}" is waiting on the GPU, which ${this.heavyOwner ?? this.gatedBy ?? 'another job'} is using; ` +
                'this step uses the next installed runtime (usually the CPU build, slower). Nothing needs reinstalling.',
            );
          } else if (memory) {
            this.deps.logger?.warn(
              `Engine pack "${packId}" did not have enough free graphics memory to start; falling back to the next installed runtime. ` +
                'Nothing needs reinstalling: another program on the graphics card, or a model too big for it, took the room.',
            );
          } else if (slow) {
            this.deps.logger?.warn(
              `Engine pack "${packId}" did not answer in time while starting; this step uses the next installed runtime. ` +
                'Nothing needs reinstalling: the computer was busy, and the next start tries it again.',
            );
          } else if (ram) {
            this.deps.logger?.warn(
              `Engine pack "${packId}" stopped while starting, twice, with the computer short of memory; this step uses the next installed runtime. ` +
                'Nothing needs reinstalling: the next start tries it again.',
            );
          } else {
            this.deps.logger?.warn(
              `Engine pack "${packId}" could not start; falling back to the next installed runtime. ` +
                'Remove or reinstall it in Settings → Engines if this persists.',
            );
          }
          this.deps.onFallback?.({
            packId,
            ...(owner ? { ownerId: owner } : {}),
            reason: busy ? 'busy' : memory ? 'memory' : slow ? 'slow' : ram ? 'ram' : 'failed',
            ...(busy && (this.heavyOwner ?? this.gatedBy) ? { busyWith: (this.heavyOwner ?? this.gatedBy)! } : {}),
          });
        }
      }
    }
    throw lastError;
  }

  async ensureRunning(
    packId: string,
    opts: {
      exclusive?: boolean;
      model?: string;
      ownerId?: string;
      headroomMiB?: number;
      /** The caller lets go of a lane this call took when it gives up (ensureRunningFirstUsable). */
      keepLaneOnFailure?: boolean;
    } = {},
  ): Promise<string> {
    const spec = ENGINE_LAUNCH_SPECS[this.providerOf(packId)];
    if (!spec) {
      throw new AppErrorException('ENGINE_UNAVAILABLE', `No launch spec for engine pack "${packId}".`);
    }

    // Claim/verify the heavy lane BEFORE touching any process, so a refused
    // caller changes nothing (in particular it must not restart-for-model-swap
    // an engine the current holder is using).
    const wantsHeavyLane = opts.exclusive === true && isHeavyPack(packId, this.providerOf(packId));
    /** Set when THIS call took a previously-free lane (so it can hand it back). */
    let claimedLane: string | undefined;
    if (wantsHeavyLane) {
      const owner = opts.ownerId ?? currentEngineOwner() ?? ANONYMOUS_OWNER;
      this.releaseStaleLane();
      if (this.heavyOwner !== owner && this.laneWaits?.(owner) === true) {
        // A dub waits its turn for the card instead of running this step on
        // the next installed runtime: the CPU build of the same 27B model is
        // many times slower, and with dubs sharing the card the lane is
        // rarely free the moment a step starts. The order and a GPU hold
        // are the waiting line's (grantLane).
        await this.waitForLane(owner, packId, opts.model);
        claimedLane = owner;
      } else {
        if (this.heavyOwner !== undefined && this.heavyOwner !== owner) {
          throw new AppErrorException(
            'ENGINE_BUSY',
            `The "${this.providerOf(packId)}" engine is in use by another dub (${this.heavyOwner}).`,
          );
        }
        if (this.heavyOwner === undefined) {
          this.checkLaneGate(owner, `the "${this.providerOf(packId)}" engine`);
          claimedLane = owner;
        }
      }
      this.takeLane(owner);
    }

    try {
      try {
        return await this.startOrReuse(packId, spec, opts, wantsHeavyLane);
      } catch (err) {
        // Crashed while the computer was short of memory: once more, after a
        // moment. An editor action failed on it while a second start, a
        // second later, worked (claude-dubber, 2026-11-30).
        if (!startedShortOfRam.has(err as object) || currentEngineSignal()?.aborted) throw err;
        this.deps.logger?.warn(`Engine "${packId}" stopped while starting with the computer short of memory: trying it once more.`);
        await new Promise<void>((resolve) => setTimeout(resolve, this.deps.ramRetryDelayMs ?? RAM_RETRY_DELAY_MS));
        return await this.startOrReuse(packId, spec, opts, wantsHeavyLane);
      }
    } catch (err) {
      // A start that never produced a usable engine must not keep the lane —
      // otherwise one missing pack locks out every later heavy run. The next
      // waiter, if any, gets it.
      if (!opts.keepLaneOnFailure && claimedLane !== undefined && this.heavyOwner === claimedLane) this.releaseHeavyLane(claimedLane);
      throw err;
    }
  }

  /** The body of {@link ensureRunning}, after the heavy-lane decision. */
  private async startOrReuse(
    packId: string,
    spec: EngineLaunchSpec,
    opts: { exclusive?: boolean; model?: string; ownerId?: string; headroomMiB?: number },
    wantsHeavyLane: boolean,
  ): Promise<string> {
    // In-flight dedup: two concurrent calls for the same pack must not spawn
    // two servers and orphan one. A start for another model is waited for and
    // then swapped (startOrReuseUnguarded): with dubs taking turns on the
    // card, the start under way can be the previous holder's, for its own
    // model, and sharing it would serve this caller the wrong weights.
    const inFlight = this.starting.get(packId);
    if (inFlight) {
      if (opts.model === undefined || this.startingModel.get(packId) === opts.model) return inFlight;
      await inFlight.catch(() => undefined);
      return this.startOrReuse(packId, spec, opts, wantsHeavyLane);
    }
    const started = this.startOrReuseUnguarded(packId, spec, opts, wantsHeavyLane);
    this.starting.set(packId, started);
    this.startingModel.set(packId, opts.model);
    try {
      return await started;
    } finally {
      if (this.starting.get(packId) === started) {
        this.starting.delete(packId);
        this.startingModel.delete(packId);
      }
    }
  }

  private async startOrReuseUnguarded(
    packId: string,
    spec: EngineLaunchSpec,
    opts: { exclusive?: boolean; model?: string; ownerId?: string; headroomMiB?: number },
    wantsHeavyLane: boolean,
  ): Promise<string> {

    const existing = this.running.get(packId);
    if (existing) {
      // Same pack, same (or unspecified) model -> reuse the running server.
      // A DIFFERENT model means a different provider wants the same runtime
      // (e.g. TranslateGemma vs the Gemma-instruct chat model on llama.cpp):
      // restart with the requested GGUF instead of silently serving the wrong
      // weights.
      if (opts.model === undefined || existing.model === opts.model) {
        // Exclusive means exclusive even when this engine is already up. The
        // GPU voice is started without the lane just to list voices; its first
        // synthesis then arrives here, and returning early would leave a
        // resident llama.cpp holding the VRAM its model is about to need.
        if (wantsHeavyLane) await this.unloadHeavyExcept(packId);
        return existing.baseUrl;
      }
      this.deps.logger?.info(`Restarting engine "${packId}" to swap its model.`);
      await existing.stop();
    }

    if (wantsHeavyLane) {
      await this.unloadHeavyExcept(packId);
    }

    const rec = await this.deps.store.get(packId);
    if (!rec) {
      throw new AppErrorException('ENGINE_PACK_MISSING', `Engine pack "${packId}" is not installed.`);
    }

    const exe = await this.resolveExecutable(rec.path, spec);
    const port = await (this.deps.allocatePort ?? allocateEphemeralPort)();
    // For uv-env packs the executable is the venv's `python`; it must be invoked
    // as `python -m <module> …`. The spec's `args` carry only the server flags
    // (e.g. --port), so prepend `-m <module>` here — without it the worker is
    // launched as `python --port <n>`, which Python rejects ("unknown option")
    // and exits instantly, surfacing as "engine did not become healthy in time".
    const threads = await this.deps.cpuThreads?.().catch(() => undefined);
    // More graphics memory left free after an out-of-memory start (ensureRunningFirstUsable).
    const headroomMiB = spec.fitsFreeMemory ? (opts.headroomMiB ?? this.headroomMiB.get(packId)) : undefined;
    const specArgs = spec.args({
      exe,
      port,
      packDir: rec.path,
      model: opts.model,
      ...(threads ? { threads } : {}),
      ...(headroomMiB ? { headroomMiB } : {}),
    });
    const args = spec.pythonModule ? ['-m', spec.pythonModule, ...specArgs] : specArgs;
    // Force UTF-8 stdio for the Python worker: on Windows the default console
    // encoding (cp1252) raises UnicodeEncodeError when the worker or its deps
    // print a non-Latin-1 string (e.g. a Vietnamese voice name), killing the
    // process. In the bundled app the Tauri sidecar already sets these on the
    // orchestrator (so they flow in via process.env); set them here too so
    // `npm run dev` and any host without the flag are covered. Our defaults come
    // first so an inherited value (if present) still wins.
    const apiKey = spec.apiKeyEnv ? randomBytes(24).toString('hex') : undefined;
    const env = {
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      ...process.env,
      ...(spec.env ? spec.env({ port, packDir: rec.path, packId, ...(threads ? { threads } : {}) }) : {}),
      ...(spec.apiKeyEnv && apiKey ? { [spec.apiKeyEnv]: apiKey } : {}),
    } as Record<string, string>;

    this.deps.logger?.info(`Starting engine "${packId}" on port ${port}${headroomMiB ? `, leaving ${headroomMiB} MiB of graphics memory free` : ''}.`);
    const spawnImpl = this.deps.spawnImpl ?? defaultSpawn;
    const child = spawnImpl(exe, args, env);

    // Capture the worker's stderr + exit so a startup crash (missing dep, a native
    // lib that won't load, a bad port bind, …) is SURFACED in the timeout error
    // instead of the opaque "did not become healthy". Bounded so we never buffer
    // unboundedly. The exit handler also clears the running entry.
    let stderrTail = '';
    // Everything the engine says, kept on disk with its start and exit: the
    // traceback of a failure mid-request (speaker detection's HTTP 500 after
    // three hours, 2026-11-21) is otherwise lost.
    const engineLog = this.deps.logsDir ? new RotatingLog(engineLogFile(this.deps.logsDir, packId)) : undefined;
    engineLog?.write(`${new Date().toISOString()} --- started on port ${port}${opts.model ? ` with ${opts.model}` : ''}\n`);
    // Signs of life for the start's wait (waitForEngineReady): an engine
    // still writing, or one that says it is listening, is not stuck.
    let lastOutputAt = Date.now();
    let listeningAt: number | undefined;
    child.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      engineLog?.write(stampLines(text));
      lastOutputAt = Date.now();
      if (listeningAt === undefined && engineSaysListening(text)) listeningAt = lastOutputAt;
    });
    let exitNote = '';
    let exitCode: number | null = null;
    /** Died before ever answering: waiting out the start timeout cannot help. */
    let crashed = false;
    child.on?.('exit', (code: number | null, signal: string | null) => {
      engineLog?.write(`${new Date().toISOString()} --- exited (${code ?? signal ?? 'no code'})\n`);
      exitCode = code;
      if (code != null && code !== 0) exitNote = ` (process exited with code ${code})`;
      else if (signal) exitNote = ` (process killed by ${signal})`;
      crashed = exitNote !== '';
      this.running.delete(packId);
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const stop = async (): Promise<void> => {
      this.running.delete(packId);
      try {
        child.kill('SIGTERM');
      } catch {
        /* already dead */
      }
      // WAIT for the process to actually exit. This used to return immediately,
      // which was harmless when offload was hard-coded — but llama.cpp now sizes
      // GPU offload to FREE device memory at load, so starting the next engine
      // while the previous one still holds its VRAM makes it under-offload for
      // the whole session. Model swaps (unloadHeavyExcept -> ensureRunning) hit
      // this every time.
      if (typeof child.once !== 'function') return; // test double
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL'); // refused to go quietly
          } catch {
            /* already dead */
          }
          finish();
        }, 10_000);
        timer.unref?.();
        child.once('exit', finish);
        child.once('error', finish);
      });
    };

    // Wait for health (the engine may take a moment to load its model).
    const probe = this.deps.healthProbe ?? httpHealthProbe;
    const healthUrl = `${baseUrl}${spec.healthPath ?? '/health'}`;
    // A crash ends the wait at once: an engine whose native library will not load
    // used to hold the user on a spinner for the full minute before saying so.
    // One still loading, or saying it listens, is given more time.
    const startTimeoutMs = this.deps.startTimeoutMs ?? 60_000;
    const ready =
      (await waitForEngineReady({
        probe: (timeoutMs) => probe(healthUrl, timeoutMs),
        crashed: () => crashed,
        lastOutputAt: () => lastOutputAt,
        listeningAt: () => listeningAt,
        timeoutMs: startTimeoutMs,
      })) && !crashed;
    if (!ready) {
      // Decided BEFORE the stop below: its own SIGTERM marks the process as
      // killed, and a start whose wait ran out was reported as "stopped while
      // starting (process killed by SIGTERM)", then written off (13:14:03Z).
      const diedByItself = crashed;
      // Up, only not answering in time: it said it was listening (the
      // backend's own stalls starved the probes, 13:14:03Z), or it was still
      // writing when the wait reached its cap. One that went silent without
      // ever listening is stuck, as the CUDA build hangs on a driver it
      // cannot use: that one is still written off.
      const slow = !diedByItself && (listeningAt !== undefined || Date.now() - lastOutputAt < startTimeoutMs);
      // Measured when it died, before anything is freed: a crash with the
      // computer short of memory is the memory's, not the install's.
      const freeShare = (this.deps.freeRamShare ?? systemFreeRamShare)();
      const shortOfRam = diedByItself && freeShare < LOW_RAM_SHARE;
      await stop();
      const tail = stderrTail.trim();
      const detail = tail ? ` Last engine output:\n${tail.slice(-1200)}` : '';
      // Say what happened. A process that exited in seconds was reported as
      // "did not become healthy in time" — as if it were slow — including the
      // whisper.cpp engine that died at once for want of a model (2026-11-16).
      const what = diedByItself
        ? `stopped while starting${exitNote}`
        : listeningAt !== undefined
          ? 'said it was listening but did not answer in time'
          : 'did not become healthy in time';
      this.deps.logger?.warn(`Engine "${packId}" ${what}.${detail}`);
      // On Windows a native library that will not load is nearly always the
      // Microsoft Visual C++ runtime, missing or older than the pack was built
      // against. "Reinstall the pack" cannot fix that; installing the runtime does.
      if (this.deps.vcRuntimeState && looksLikeVcRuntimeFailure(exitCode, tail)) {
        const vc = await this.deps.vcRuntimeState().catch(() => undefined);
        if (vc && vc.state !== 'ok') {
          const packName = findPack(packId)?.displayName;
          throw new AppErrorException({
            ...vcRuntimeError(vc.state, {
              context: 'run',
              ...(packName ? { packName } : {}),
              ...(vc.state === 'outdated' ? { version: vc.version } : {}),
            }),
            cause: tail.slice(-600) || exitNote.trim(),
          });
        }
      }
      // A graphics card too full to start it is not a broken install: saying
      // "reinstall" sent the user the wrong way (claude-dubber, 2026-11-27).
      if (looksLikeGpuOutOfMemory(stderrTail)) {
        const full = new AppErrorException('ENGINE_UNAVAILABLE', `Engine "${packId}" ran out of graphics memory while starting.${detail}`, {
          remediation:
            'The graphics card did not have enough free memory for this engine. Nothing needs reinstalling: close other programs that use the graphics card, or choose a smaller model in Settings → Engines.',
        });
        outOfGpuMemory.add(full);
        throw full;
      }
      // A computer busy with other dubs, renders or a big model's load, not a
      // broken install.
      if (slow) {
        const busy = new AppErrorException('ENGINE_UNAVAILABLE', `Engine "${packId}" ${what}.${detail}`, {
          remediation:
            'The computer was too busy for the engine to answer in time (other dubs, renders, or a large model loading). Nothing needs reinstalling: run the step again, or let the other work finish first.',
        });
        startTimedOut.add(busy);
        throw busy;
      }
      if (shortOfRam) {
        const free = Math.round(freeShare * 100);
        const short = new AppErrorException('ENGINE_UNAVAILABLE', `Engine "${packId}" ${what} with the computer short of memory (${free} % free).${detail}`, {
          remediation:
            `The computer had only ${free} % of its memory free when the engine started. Nothing needs reinstalling: let a dub that holds a large model finish, or close programs that use a lot of memory, then run it again.`,
        });
        startedShortOfRam.add(short);
        throw short;
      }
      throw new AppErrorException(
        'ENGINE_UNAVAILABLE',
        `Engine "${packId}" ${what}.${detail}`,
        {
          remediation:
            'The local engine process failed to start or respond. Reinstall the engine pack in Settings → Engines, or switch this phase to a local CPU provider (e.g. Piper for TTS).',
        },
      );
    }

    const instance: RunningEngine = {
      packId,
      baseUrl,
      port,
      ...(apiKey ? { apiKey } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      stop,
    };
    this.running.set(packId, instance);
    return baseUrl;
  }

  /** Stop one engine. */
  async stop(packId: string): Promise<void> {
    await this.running.get(packId)?.stop();
  }

  /** Stop every running engine (call on app shutdown / project completion). */
  async stopAll(): Promise<void> {
    this.heavyOwner = undefined;
    // Nothing starts once the engines stop (the app is quitting): the dubs
    // still waiting for the card are told so instead of taking it.
    for (const w of [...this.laneQueue]) {
      this.dropWaiter(w);
      w.refuse(new AppErrorException('ENGINE_UNAVAILABLE', 'VideoDubber is stopping its engines.'));
    }
    await Promise.all([...this.running.values()].map((e) => e.stop()));
  }

  /** Stop all heavy engines except the one named (the exclusive policy). */
  private async unloadHeavyExcept(keepPackId: string): Promise<void> {
    for (const [id, inst] of this.running) {
      if (id === keepPackId) continue;
      if (isHeavyPack(id, this.providerOf(id))) {
        this.deps.logger?.info(`Unloading heavy engine "${id}" to free memory for "${keepPackId}".`);
        await inst.stop();
      }
    }
  }

  /** Pack id == provider id by convention in the catalog; map both ways here. */
  private providerOf(packId: string): string {
    // whisper-cpp-metal/cuda/vulkan -> whisper-cpp; llama-cpp-* -> local-llm; etc.
    if (packId.startsWith('whisper-cpp')) return 'whisper-cpp';
    if (packId.startsWith('llama-cpp')) return 'local-llm';
    if (packId === 'tts-neural') return 'neural-tts';
    if (packId === 'tts-neural-v2') return 'neural-tts-v2';
    if (packId === 'separation-audio') return 'audio-separator';
    if (packId === 'alignment-whisperx') return 'whisperx';
    if (packId === 'translation-libretranslate') return 'libretranslate';
    // Anything else (e.g. tts-omnivoice): map via the catalog's providerId, so a
    // NEW pack's launch spec is found without adding a line here. Falls back to the
    // pack id only if it isn't in the catalog.
    return findPack(packId)?.providerId ?? packId;
  }

  /**
   * Headers a caller must send to the running engine at `baseUrl` (its bearer
   * token, when the engine was launched with one). Empty for engines without a
   * key, or for a URL no running instance owns.
   */
  authHeaders(baseUrl: string): Record<string, string> {
    const norm = baseUrl.replace(/\/$/, '');
    for (const inst of this.running.values()) {
      if (inst.baseUrl.replace(/\/$/, '') === norm && inst.apiKey) return { Authorization: `Bearer ${inst.apiKey}` };
    }
    return {};
  }

  /** Find the server binary (binary pack) or the venv python (uv-env pack). */
  private async resolveExecutable(packDir: string, spec: EngineLaunchSpec): Promise<string> {
    if (spec.pythonModule) {
      const py = process.platform === 'win32' ? path.join('venv', 'Scripts', 'python.exe') : path.join('venv', 'bin', 'python');
      const full = path.join(packDir, py);
      if (await exists(full)) return full;
      throw new AppErrorException('ENGINE_UNAVAILABLE', `Python venv missing in pack at ${packDir}.`);
    }
    for (const name of spec.binaryNames ?? []) {
      const found = await findFile(packDir, name);
      if (found) return found;
    }
    throw new AppErrorException('ENGINE_UNAVAILABLE', `Server binary not found in pack at ${packDir}.`);
  }
}

// --------------------------------------------------------------------------
// Helpers (exported where useful for tests)
// --------------------------------------------------------------------------

/** Recursively search a directory for a file with the given basename. */
export async function findFile(root: string, name: string, depth = 4): Promise<string | undefined> {
  if (depth < 0) return undefined;
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isFile() && e.name === name) return full;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findFile(path.join(root, e.name), name, depth - 1);
      if (found) return found;
    }
  }
  return undefined;
}

async function exists(p: string): Promise<boolean> {
  return fsp
    .stat(p)
    .then(() => true)
    .catch(() => false);
}

/** Poll `fn` until it returns true or the deadline passes. */
export async function waitFor(fn: () => Promise<boolean>, timeoutMs: number, intervalMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // First attempt immediately.
  for (;;) {
    if (await fn().catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Allocate a free ephemeral loopback port. */
export function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('could not allocate a port'))));
    });
  });
}

/** Default HTTP health probe: any non-5xx response counts as ready. */
/** The share of the computer's memory free now. */
function systemFreeRamShare(): number {
  return os.freemem() / Math.max(1, os.totalmem());
}

async function httpHealthProbe(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500;
  } catch {
    return false;
  }
}

function defaultSpawn(cmd: string, args: string[], env: Record<string, string>): ChildProcess {
  // windowsHide: don't pop a console window for each spawned worker on Windows.
  return spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], env, windowsHide: true });
}
