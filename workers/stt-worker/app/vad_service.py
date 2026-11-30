"""Where speech is in an audio file: the "speech map" the orchestrator uses to
anchor transcript lines to the moment they are actually spoken.

Why it exists: both speech-to-text engines can stretch a short line across
seconds of music or fighting. faster-whisper does it when its own VAD restores
timestamps across a removed gap (a line's first word lands in the previous
speech chunk's padding); whisper.cpp does it when a 30-second window opens on
non-speech. On a real 31-minute Chinese video 15.5% of lines started a median
7 s early (max 46 s), so the dub was voiced before the speaker spoke and the
subtitle sat on screen through the music. faster-whisper's word timings fix its
own lines; whisper.cpp returns no usable word timings, so its lines need this.

Uses the Silero model that ships INSIDE faster-whisper, so it needs no download
and works whichever engine transcribed the project. It is finer than the
transcription VAD (300 ms silence / 100 ms pad against 2000 / 400) because the
goal here is boundaries, not chunks to transcribe.

The audio is read and fed to the model in blocks. faster-whisper's
get_speech_timestamps takes the whole file as one float array, and its model
copies it twice more (padded, then with each window's context): the 27.8-hour
join of Xuyên Không Về Đại Tống, a 3.2 GB WAV, failed with onnxruntime's "bad
allocation" past 20 GB, and the worker kept the 20 GB while TranslateGemma
27B loaded (claude-dubber, 2026-11-30). Fed in blocks of the model's own
batches, with its state and each window's context carried across, the
probabilities are the very same (measured bit for bit), in about 20 MB.
"""

from __future__ import annotations

import logging
import wave
from collections.abc import Iterator

from .schemas import SpeechRegion, SpeechRegionsRequest, SpeechRegionsResponse
from .whisper_service import _load_audio_samples

logger = logging.getLogger("videodubber.stt.vad")

SAMPLE_RATE = 16000
#: Silero's window, and the samples before each window it reads with it (faster_whisper.vad.SileroVADModel).
WINDOW = 512
CONTEXT = 64
#: Windows per model call: faster-whisper's own batch (SileroVADModel's encoder_batch_size).
BATCH_WINDOWS = 10_000


def speech_regions(req: SpeechRegionsRequest) -> SpeechRegionsResponse:
    # Heavy import (onnxruntime), loaded on first use like the model itself.
    from faster_whisper.vad import VadOptions, get_speech_timestamps  # noqa: PLC0415

    options = VadOptions(
        threshold=req.threshold,
        min_silence_duration_ms=req.minSilenceMs,
        speech_pad_ms=req.padMs,
    )
    wav = _open_plain_wav(req.audioPath)
    if wav is not None:
        with wav:
            total = wav.getnframes()
            probs = _speech_probs(_blocks(wav, total))
        stamps = _timestamps(probs, total, options)
    else:
        # Not the pipeline's own 16 kHz mono PCM WAV (a user's file): decoded
        # whole, as before.
        audio = _load_audio_samples(req.audioPath)
        total = len(audio)
        stamps = get_speech_timestamps(audio, options, sampling_rate=SAMPLE_RATE)
    regions = [
        SpeechRegion(
            startMs=round(s["start"] * 1000 / SAMPLE_RATE),
            endMs=round(s["end"] * 1000 / SAMPLE_RATE),
        )
        for s in stamps
    ]
    duration_ms = round(total * 1000 / SAMPLE_RATE)
    logger.info("Speech map for %s: %d regions over %d ms.", req.audioPath, len(regions), duration_ms)
    return SpeechRegionsResponse(durationMs=duration_ms, regions=regions)


def _open_plain_wav(path: str) -> wave.Wave_read | None:
    """The file as a 16 kHz mono 16-bit PCM WAV, or None when it is not one (or cannot be opened)."""
    try:
        wav = wave.open(path, "rb")  # noqa: SIM115 - closed by the caller's `with`
    except (wave.Error, EOFError, OSError):
        return None
    if wav.getsampwidth() == 2 and wav.getnchannels() == 1 and wav.getframerate() == SAMPLE_RATE:
        return wav
    wav.close()
    return None


def _blocks(wav: wave.Wave_read, total: int, batch_windows: int | None = None) -> Iterator[tuple[object, bool]]:
    """The audio as float32 blocks of `batch_windows` windows, the last one
    zero-padded as faster-whisper pads the whole: to a multiple of the window,
    a whole window more when it already is one. With whether it is the last."""
    import numpy as np  # noqa: PLC0415

    padded_total = total + (WINDOW - total % WINDOW)
    block = (batch_windows or BATCH_WINDOWS) * WINDOW
    offset = 0
    while offset < padded_total:
        size = min(block, padded_total - offset)
        frames = max(0, min(size, total - offset))
        samples = np.zeros(size, dtype=np.float32)
        if frames > 0:
            raw = wav.readframes(frames)
            samples[: len(raw) // 2] = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        offset += size
        yield samples, offset >= padded_total


def _speech_probs(blocks: Iterator[tuple[object, bool]]):
    """Silero's speech probability for every window, block by block: exactly
    SileroVADModel.__call__ over the whole padded audio. Each window is read
    with the last CONTEXT samples of the one before it (zeros for the first),
    the model's state goes from one call to the next, and the last window's own
    last CONTEXT samples are zeroed, as there (its `context[-1] = 0` writes
    through a view of the audio)."""
    import numpy as np  # noqa: PLC0415
    from faster_whisper.vad import get_vad_model  # noqa: PLC0415

    session = get_vad_model().session
    h = np.zeros((1, 1, 128), dtype="float32")
    c = np.zeros((1, 1, 128), dtype="float32")
    tail = np.zeros(CONTEXT, dtype="float32")
    out = []
    for samples, last in blocks:
        windows = samples.reshape(-1, WINDOW)
        contexts = np.empty((windows.shape[0], CONTEXT), dtype="float32")
        contexts[0] = tail
        contexts[1:] = windows[:-1, -CONTEXT:]
        next_tail = windows[-1, -CONTEXT:].copy()
        if last:
            windows[-1, -CONTEXT:] = 0
        probs, h, c = session.run(None, {"input": np.concatenate([contexts, windows], axis=1), "h": h, "c": c})
        out.append(probs.reshape(-1))
        tail = next_tail
    return np.concatenate(out) if out else np.zeros(0, dtype="float32")


def _timestamps(speech_probs, audio_length_samples: int, vad_options) -> list[dict]:
    """faster_whisper.vad.get_speech_timestamps from its model's probabilities
    on: the same thresholds, splits and padding, line for line (faster-whisper
    1.2, MIT; adapted from snakers4/silero-vad, MIT), so a map measured in
    blocks is the map measured whole."""
    sampling_rate = SAMPLE_RATE
    threshold = vad_options.threshold
    neg_threshold = vad_options.neg_threshold
    min_speech_duration_ms = vad_options.min_speech_duration_ms
    max_speech_duration_s = vad_options.max_speech_duration_s
    min_silence_duration_ms = vad_options.min_silence_duration_ms
    window_size_samples = WINDOW
    speech_pad_ms = vad_options.speech_pad_ms
    min_speech_samples = sampling_rate * min_speech_duration_ms / 1000
    speech_pad_samples = sampling_rate * speech_pad_ms / 1000
    max_speech_samples = sampling_rate * max_speech_duration_s - window_size_samples - 2 * speech_pad_samples
    min_silence_samples = sampling_rate * min_silence_duration_ms / 1000
    min_silence_samples_at_max_speech = sampling_rate * 98 / 1000

    triggered = False
    speeches: list[dict] = []
    current_speech: dict = {}
    if neg_threshold is None:
        neg_threshold = max(threshold - 0.15, 0.01)

    # to save potential segment end (and tolerate some silence)
    temp_end = 0
    # to save potential segment limits in case of maximum segment size reached
    prev_end = next_start = 0

    for i, speech_prob in enumerate(speech_probs):
        if (speech_prob >= threshold) and temp_end:
            temp_end = 0
            if next_start < prev_end:
                next_start = window_size_samples * i

        if (speech_prob >= threshold) and not triggered:
            triggered = True
            current_speech["start"] = window_size_samples * i
            continue

        if triggered and (window_size_samples * i) - current_speech["start"] > max_speech_samples:
            if prev_end:
                current_speech["end"] = prev_end
                speeches.append(current_speech)
                current_speech = {}
                # previously reached silence (< neg_thres) and is still not speech (< thres)
                if next_start < prev_end:
                    triggered = False
                else:
                    current_speech["start"] = next_start
                prev_end = next_start = temp_end = 0
            else:
                current_speech["end"] = window_size_samples * i
                speeches.append(current_speech)
                current_speech = {}
                prev_end = next_start = temp_end = 0
                triggered = False
                continue

        if (speech_prob < neg_threshold) and triggered:
            if not temp_end:
                temp_end = window_size_samples * i
            # condition to avoid cutting in very short silence
            if (window_size_samples * i) - temp_end > min_silence_samples_at_max_speech:
                prev_end = temp_end
            if (window_size_samples * i) - temp_end < min_silence_samples:
                continue
            current_speech["end"] = temp_end
            if (current_speech["end"] - current_speech["start"]) > min_speech_samples:
                speeches.append(current_speech)
            current_speech = {}
            prev_end = next_start = temp_end = 0
            triggered = False
            continue

    if current_speech and (audio_length_samples - current_speech["start"]) > min_speech_samples:
        current_speech["end"] = audio_length_samples
        speeches.append(current_speech)

    for i, speech in enumerate(speeches):
        if i == 0:
            speech["start"] = int(max(0, speech["start"] - speech_pad_samples))
        if i != len(speeches) - 1:
            silence_duration = speeches[i + 1]["start"] - speech["end"]
            if silence_duration < 2 * speech_pad_samples:
                speech["end"] += int(silence_duration // 2)
                speeches[i + 1]["start"] = int(max(0, speeches[i + 1]["start"] - silence_duration // 2))
            else:
                speech["end"] = int(min(audio_length_samples, speech["end"] + speech_pad_samples))
                speeches[i + 1]["start"] = int(max(0, speeches[i + 1]["start"] - speech_pad_samples))
        else:
            speech["end"] = int(min(audio_length_samples, speech["end"] + speech_pad_samples))

    return speeches
