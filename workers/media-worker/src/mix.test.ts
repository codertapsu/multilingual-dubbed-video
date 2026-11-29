import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Mock the ffmpeg/ffprobe shells so duckAndMix's two-pass logic is testable
// without real binaries. The pure helpers (loudnormMeasurementsUsable,
// parseLoudnormJson, buildMixFilterComplex) don't touch these.
vi.mock('./exec.js', () => ({
  runFfmpeg: vi.fn(),
  assertInputReadable: vi.fn(),
  assertOutputWritable: vi.fn(),
}));
vi.mock('./probe.js', () => ({ probeDurationMs: vi.fn(async () => 1234) }));

import { runFfmpeg } from './exec.js';
import {
  balancedSum,
  buildMixArgs,
  buildMixFilterComplex,
  duckAndMix,
  duckByWindows,
  graphFromFile,
  levelingOf,
  loudnormMeasurementsUsable,
  MAX_INLINE_GRAPH_CHARS,
  parseIntegratedLufs,
  parseLoudnormJson,
  songGateExpr,
  VOICE_COMPRESSOR,
  type DuckAndMixInput,
  type LoudnormMeasurements,
} from './mix.js';

const runFfmpegMock = vi.mocked(runFfmpeg);

const measurements = (o: Partial<LoudnormMeasurements> = {}): LoudnormMeasurements => ({
  input_i: '-18.0',
  input_tp: '-2.0',
  input_lra: '7.0',
  input_thresh: '-28.0',
  target_offset: '0.5',
  ...o,
});

describe('loudnorm silent-input guard (regression: measured_I=-inf, exit 222)', () => {
  it('accepts finite, in-range measurements (normal program)', () => {
    expect(loudnormMeasurementsUsable(measurements())).toBe(true);
  });

  it('rejects -inf measurements from a silent/near-silent program', () => {
    // A digitally-silent dub measures input_i / thresh / TP as "-inf"; ffmpeg then
    // rejects measured_I=-inf as out of [-99, 0] and aborts (exit 222). The guard
    // makes duckAndMix fall back to single-pass loudnorm instead of crashing.
    expect(loudnormMeasurementsUsable(measurements({ input_i: '-inf' }))).toBe(false);
    expect(loudnormMeasurementsUsable(measurements({ input_thresh: '-inf' }))).toBe(false);
    expect(loudnormMeasurementsUsable(measurements({ input_tp: '-inf' }))).toBe(false);
  });

  it('rejects an integrated loudness outside loudnorm’s [-99, 0] range', () => {
    expect(loudnormMeasurementsUsable(measurements({ input_i: '-120' }))).toBe(false);
    expect(loudnormMeasurementsUsable(measurements({ input_i: '3' }))).toBe(false);
  });

  it('rejects out-of-range input_lra / target_offset (also forwarded to pass 2)', () => {
    // loudnormApplyFilter forwards these too, so a degenerate value aborts pass 2.
    expect(loudnormMeasurementsUsable(measurements({ input_lra: '-inf' }))).toBe(false);
    expect(loudnormMeasurementsUsable(measurements({ input_lra: '-1' }))).toBe(false); // LRA must be >= 0
    expect(loudnormMeasurementsUsable(measurements({ target_offset: 'inf' }))).toBe(false);
  });

  it('parses a real ffmpeg-8.x silent-program block (input_i/tp=-inf, offset=inf) and rejects it', () => {
    // What ffmpeg 8.x actually prints for digital silence: I and TP are "-inf",
    // threshold is the finite -70 default, and target_offset is "inf".
    const stderr =
      'frame=… \n{\n  "input_i" : "-inf",\n  "input_tp" : "-inf",\n  "input_lra" : "0.00",\n' +
      '  "input_thresh" : "-70.00",\n  "target_offset" : "inf"\n}\n';
    const m = parseLoudnormJson(stderr);
    expect(m?.input_i).toBe('-inf');
    expect(loudnormMeasurementsUsable(m!)).toBe(false);
  });
});

describe('mix filtergraph (unchanged behavior sanity)', () => {
  const base: DuckAndMixInput = {
    originalAudio: 'orig.wav',
    ttsTimeline: 'tts.wav',
    output: 'out.wav',
    duckingLevelDb: -15,
    ttsGainDb: 0,
    includeBackground: false,
    duck: false,
  };

  it('no-background mix is just the normalized TTS', () => {
    const fc = buildMixFilterComplex(base);
    expect(fc).toContain('[1:a]');
    expect(fc).toContain('[tts]loudnorm');
    expect(fc).not.toContain('[0:a]'); // original unused
  });
});

// Lines kept as the original song (F7): the original plays as it is in their
// windows. Checked against ffmpeg 8.1.1 on synthetic audio while writing it:
// in a window the original came out at its own level (-21.1 dB), the bed
// around it at -12 dB, the vocal stem only inside it.
describe('song windows: the original as it is', () => {
  const songs = [{ startMs: 3000, endMs: 5000 }];
  const base: DuckAndMixInput = {
    originalAudio: 'orig.wav',
    ttsTimeline: 'tts.wav',
    output: 'out.wav',
    duckingLevelDb: -12,
    ttsGainDb: 0,
    includeBackground: true,
    duck: true,
  };

  it('leaves every graph exactly as it was without songs', () => {
    for (const opts of [base, { ...base, duck: false }, { ...base, includeBackground: false }, { ...base, includeBackground: false, roomTone: true }]) {
      expect(buildMixFilterComplex({ ...opts, keepOriginal: [] })).toBe(buildMixFilterComplex(opts));
      expect(buildMixFilterComplex(opts)).not.toContain('eval=frame');
    }
  });

  it('gates 1 inside a window, ramping outside it', () => {
    expect(songGateExpr(songs)).toBe('min(1,clip(min(t-2.75,5.25-t)/0.25,0,1))');
    expect(songGateExpr([])).toBe('0');
  });

  it('keep: the ducked bed is lowered everywhere but in the songs', () => {
    const fc = buildMixFilterComplex({ ...base, keepOriginal: songs });
    expect(fc).toContain("[ducked]volume='0.251189+0.748811*min(1,clip(min(t-2.75,5.25-t)/0.25,0,1))':eval=frame[bg]");
    const flat = buildMixFilterComplex({ ...base, duck: false, keepOriginal: songs });
    expect(flat).toContain("[orig]volume='0.251189+0.748811*");
  });

  it('replace-vocals: the vocal stem comes back in the songs only (a third input)', () => {
    const opts: DuckAndMixInput = { ...base, duck: false, duckingLevelDb: 0, originalAudio: 'me.wav', originalVocals: 'vocals.wav', keepOriginal: songs };
    const fc = buildMixFilterComplex(opts);
    expect(fc).toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume='min(1,");
    expect(fc).toContain('[tts][bg][voc]amix=inputs=3');
    expect(fc).toContain('[orig]volume=0dB[bg]');
    expect(buildMixArgs(opts).slice(0, 7)).toEqual(['-y', '-i', 'me.wav', '-i', 'tts.wav', '-i', 'vocals.wav']);
    // No song: no third input.
    expect(buildMixArgs({ ...opts, keepOriginal: [] })).not.toContain('vocals.wav');
  });

  it('remove: the original plays in the songs, under the room tone', () => {
    const fc = buildMixFilterComplex({ ...base, includeBackground: false, roomTone: true, keepOriginal: songs });
    expect(fc).toContain("[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume='min(1,");
    expect(fc).toContain('[tts][room][song]amix=inputs=3:duration=first');
    const bare = buildMixFilterComplex({ ...base, includeBackground: false, keepOriginal: songs });
    expect(bare).toContain('[tts][song]amix=inputs=2:duration=first');
  });

  it('sums many windows as a shallow tree: ffmpeg refuses a chain of ~150 terms', () => {
    const terms = Array.from({ length: 700 }, (_, i) => `x${i}`);
    const sum = balancedSum(terms);
    for (const chain of sum.split(/[()]/)) expect(chain.split('+').filter(Boolean).length).toBeLessThanOrEqual(16);
    expect(sum.match(/x\d+/g)).toHaveLength(700);
  });

  it('moves a graph too long for a command line into a file', () => {
    expect(graphFromFile(['-filter_complex', 'short', '-map', '[out]'], 'g.txt')).toBeUndefined();
    const long = 'x'.repeat(MAX_INLINE_GRAPH_CHARS + 1);
    expect(graphFromFile(['-y', '-filter_complex', long, '-map', '[out]'], 'g.txt')).toEqual({
      args: ['-y', '-/filter_complex', 'g.txt', '-map', '[out]'],
      graph: long,
    });
  });
});

// End users could not hear dubbed lines (2026-11-29): the original went down
// under a line by as much as the line was loud, so a quiet line over a loud
// scene stood 1-4 LU above the original's own dialogue. Measured on three
// series with ffmpeg 8.1.1 while writing this: over the lines' own windows,
// 20 dB down, the quietest line stands 13-18 LU above it.
describe('the voice on top: leveled, and the original down over its windows', () => {
  const base: DuckAndMixInput = {
    originalAudio: 'orig.wav',
    ttsTimeline: 'tts.wav',
    output: 'out.wav',
    duckingLevelDb: -12,
    ttsGainDb: 0,
    includeBackground: true,
    duck: true,
  };
  const lines = [
    { startMs: 1000, endMs: 2500 },
    { startMs: 4000, endMs: 6000 },
  ];

  it('lowers the original by a set depth over the voice windows, eased in and out', () => {
    expect(duckByWindows(-20, lines)).toBe(
      "volume='1-0.9*min(1,clip(min(t-0.85,2.65-t)/0.15,0,1)+clip(min(t-3.85,6.15-t)/0.15,0,1))':eval=frame",
    );
    const fc = buildMixFilterComplex({ ...base, voiceWindows: lines });
    expect(fc).toContain("[orig]volume=-12dB,volume='1-0.9*min(1,");
    // No voice-keyed compressor beside it.
    expect(fc).not.toContain('sidechaincompress');
    // A light dip under the music and effects (replace-vocals).
    expect(buildMixFilterComplex({ ...base, duckingLevelDb: 0, duckDepthDb: -10, voiceWindows: lines })).toContain("[orig]volume=0dB,volume='1-0.683772*");
  });

  it('keeps the song windows at full level and the voice windows down, in one bed', () => {
    const fc = buildMixFilterComplex({ ...base, voiceWindows: lines, keepOriginal: [{ startMs: 8000, endMs: 9000 }] });
    expect(fc).toContain("[orig]volume='0.251189+0.748811*min(1,clip(min(t-7.75,9.25-t)/0.25,0,1))':eval=frame,volume='1-0.9*");
  });

  it('a dub with no voice window lowers nothing; one without windows keeps the compressor it had', () => {
    expect(buildMixFilterComplex({ ...base, voiceWindows: [] })).toContain('[orig]volume=-12dB[bg]');
    expect(buildMixFilterComplex(base)).toContain('sidechaincompress=threshold=0.05');
  });

  it('levels the voice before the user\'s own gain, and evens it out', () => {
    const fc = buildMixFilterComplex({ ...base, voiceLevelingDb: 2.2, ttsGainDb: 3, voiceWindows: lines });
    expect(fc).toContain(`[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=2.2dB,${VOICE_COMPRESSOR},volume=3dB[tts]`);
    expect(buildMixFilterComplex(base)).not.toContain('acompressor');
  });

  it('reads the integrated loudness from ebur128, and levels toward the reference within bounds', () => {
    expect(parseIntegratedLufs('[Parsed_ebur128_0] Summary:\n\n  Integrated loudness:\n    I:         -20.2 LUFS\n    Threshold: -30.6 LUFS\n')).toBe(-20.2);
    expect(parseIntegratedLufs('    I:         -inf LUFS\n')).toBeUndefined();
    expect(parseIntegratedLufs('no summary')).toBeUndefined();
    expect(levelingOf(-20.2)).toEqual({ voiceLevelingDb: 2.2 });
    expect(levelingOf(-60)).toEqual({ voiceLevelingDb: 18 });
    expect(levelingOf(undefined)).toEqual({});
  });
});

describe('duckAndMix two-pass loudnorm + silent fallback', () => {
  // duckAndMix writes through writeAtomically (ffmpeg -> `<dest>.partial.wav`,
  // renamed on success), so the fake ffmpeg has to actually produce the file it
  // was told to write — that rename IS the behavior protecting resume from a
  // truncated mix.
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vd-mix-test-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const base: DuckAndMixInput = {
    originalAudio: 'orig.wav',
    ttsTimeline: 'tts.wav',
    get output(): string {
      return join(dir, 'out.wav');
    },
    duckingLevelDb: -15,
    ttsGainDb: 0,
    includeBackground: false,
    duck: false,
    twoPassLoudnorm: true,
  };

  afterEach(() => runFfmpegMock.mockReset());

  /** Stand in for ffmpeg: emit the requested WAV, then report `stderr`. */
  const fakeFfmpeg = (stderr: string) => async (args: string[]) => {
    const out = args[args.length - 1] ?? '';
    if (out.endsWith('.wav')) writeFileSync(out, 'RIFF', 'utf8');
    return { stdout: '', stderr, exitCode: 0 };
  };

  it('levels the voice it measured, then raises the measured program to its target, peaks limited', async () => {
    runFfmpegMock.mockImplementation((async (args: string[]) => {
      const out = args[args.length - 1] ?? '';
      if (out.endsWith('.wav')) writeFileSync(out, 'RIFF', 'utf8');
      // The voice timeline alone: ebur128's summary.
      if (args.includes('ebur128=framelog=quiet')) return { stdout: '', stderr: 'Summary:\n  Integrated loudness:\n    I:         -22.5 LUFS\n', exitCode: 0 };
      return { stdout: '', stderr: JSON.stringify({ input_i: '-18', input_tp: '-2', input_lra: '7', input_thresh: '-28', target_offset: '0.5' }), exitCode: 0 };
    }) as never);
    await duckAndMix(base);
    expect(runFfmpegMock).toHaveBeenCalledTimes(3); // the voice, the program, the mix
    const [measureVoice, measureMix, apply] = runFfmpegMock.mock.calls.map((c) => c[0].join(' '));
    expect(measureVoice).toContain('-i tts.wav -af ebur128=framelog=quiet');
    // -22.5 LUFS to the -18 reference: +4.5 dB, then evened out, in both passes.
    expect(measureMix).toContain('volume=4.5dB,acompressor=');
    expect(apply).toContain('volume=4.5dB,acompressor=');
    expect(apply).toContain('[tts]volume=4.00dB,alimiter=limit=0.841395:attack=5:release=50:level=0:latency=1[out]');
    expect(apply).not.toContain('loudnorm');
  });

  it('falls back to single-pass (no measured values) when the program is silent', async () => {
    // ffmpeg-8.x silent analysis: I/TP=-inf, offset=inf -> unusable -> single pass.
    runFfmpegMock.mockImplementation(
      fakeFfmpeg('{ "input_i":"-inf","input_tp":"-inf","input_lra":"0.00","input_thresh":"-70.00","target_offset":"inf" }') as never,
    );
    await duckAndMix(base);
    expect(runFfmpegMock).toHaveBeenCalledTimes(3);
    expect(runFfmpegMock.mock.calls[1]![0]).toContain('-f'); // pass 1 = `-f null` measure
    const apply = runFfmpegMock.mock.calls[2]![0].join(' ');
    expect(apply).toContain('loudnorm=I=-14'); // single-pass dynamic loudnorm, at the target
    expect(apply).not.toContain('alimiter'); // NOT the two-pass apply
    // An unmeasured voice is mixed as it is.
    expect(apply).not.toContain('acompressor');
  });

  it('writes to <dest>.partial.wav and leaves nothing behind when ffmpeg fails', async () => {
    // Regression: a cancelled/crashed mix used to leave a truncated, NON-EMPTY
    // final_mix.wav that the pipeline's resume check accepted as a finished
    // step — the next run skipped Mix Audio and shipped a half-length dub.
    const dest = join(dir, 'fails.wav');
    const seen: string[] = [];
    runFfmpegMock.mockImplementation((async (args: string[]) => {
      const out = args[args.length - 1] ?? '';
      seen.push(out);
      if (out.endsWith('.wav')) writeFileSync(out, 'TRUNCATED', 'utf8');
      throw new Error('ffmpeg exited with code 255');
    }) as never);

    await expect(duckAndMix({ ...base, output: dest, twoPassLoudnorm: false })).rejects.toThrow(
      'ffmpeg exited with code 255',
    );
    // The voice's measure failing only leaves it unleveled; the mix's own write is the partial.
    expect(seen.filter((out) => out !== 'NUL' && out !== '/dev/null')).toEqual([join(dir, 'fails.partial.wav')]);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(join(dir, 'fails.partial.wav'))).toBe(false);
  });
});
