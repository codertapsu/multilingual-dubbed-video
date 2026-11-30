"""What a request does with a model pair, as plain functions of (diarizer,
embedder, job).

The same functions run in the engine's worker processes (procpool.py) and, in
tests, on an in-process pair (pool.ModelPool). A job is small and picklable:
it names its audio, and the function reads the audio itself, in the process
that runs it, so a 10-minute part's 38 MB of samples never crosses a pipe. It
returns the response body as plain data.

Audio that cannot be read raises BadAudio (or AudioTooLong) whatever runs the
job, so the HTTP layer answers 400 (413) for the request's audio and never for
a failure inside the models.
"""

from __future__ import annotations

import time
import wave
from dataclasses import dataclass
from typing import Callable, Optional

import numpy as np

from .core import AudioTooLong, Diarizer, Embedder, Turn, read_audio_window, read_wav_16k_mono, read_wav_window
from .gender import genders
from .prints import profile_json, recording_voice, speaker_profiles

# Under a second there is no speaker to tell apart (diar_chunks.py).
MIN_CHUNK_SAMPLES = 16_000
# /embed is for a short recording read whole into memory: a preview, a clip.
EMBED_MAX_MS = 10 * 60_000


class BadAudio(ValueError):
    """The request's audio cannot be read (not 16 kHz mono 16-bit, not a WAV, cut short)."""


def turn_json(t: Turn, offset_ms: int = 0) -> dict:
    return {"startMs": t.start_ms + offset_ms, "endMs": t.end_ms + offset_ms, "speaker": t.speaker}


def print_json(vec: Optional[np.ndarray]) -> list[float]:
    return [round(float(v), 6) for v in vec] if vec is not None else []


def _read(read: Callable[[], np.ndarray]) -> np.ndarray:
    try:
        return read()
    except AudioTooLong:
        raise
    except (ValueError, EOFError, wave.Error) as exc:
        raise BadAudio(str(exc)) from exc


def make_sherpa_pair(threads: int) -> tuple[Diarizer, Embedder]:
    """One pair of the engine's real models, each on `threads` threads. They
    load on first use (core.py), in the process that uses them."""
    return Diarizer(threads), Embedder(threads)


@dataclass(frozen=True)
class DiarizeJob:
    """POST /diarize: the whole file in one pass (under an hour)."""

    audio_path: str
    threshold: float
    num_speakers: int = -1
    with_speakers: bool = False


def diarize_whole(diarizer: Diarizer, embedder: Embedder, job: DiarizeJob) -> dict:
    samples = _read(lambda: read_wav_16k_mono(job.audio_path))
    if samples.size == 0:
        return {"turns": [], "speakers": 0, "processMs": 0, **({"speakerInfo": []} if job.with_speakers else {})}
    t0 = time.perf_counter()
    turns, _ = diarizer.run(samples, job.threshold, job.num_speakers)
    body: dict = {
        "turns": [turn_json(t) for t in turns],
        "speakers": len({t.speaker for t in turns}),
    }
    if job.with_speakers:
        profiles = speaker_profiles(samples, turns, embedder.embed)
        found = genders([p.print for p in profiles], [p.f0_hz for p in profiles], [p.low_share for p in profiles], [p.sec for p in profiles])
        body["speakerInfo"] = [
            {
                "speaker": p.local,
                "sec": round(p.sec, 2),
                "printSec": round(p.print_sec, 2),
                "print": print_json(p.print),
                "f0Hz": p.f0_hz,
                "lowShare": p.low_share,
                "gender": g.label,
                "genderConfidence": g.confidence,
            }
            for p, g in zip(profiles, found)
        ]
    body["processMs"] = int((time.perf_counter() - t0) * 1000)
    return body


@dataclass(frozen=True)
class ChunkJob:
    """POST /diarize-chunk: one window of a long file."""

    audio_path: str
    start_ms: int
    end_ms: int
    threshold: float
    num_speakers: int = -1
    max_pieces: int = 8
    max_piece_ms: int = 8_000
    max_print_ms: int = 45_000


def diarize_chunk(diarizer: Diarizer, embedder: Embedder, job: ChunkJob) -> dict:
    samples = _read(lambda: read_wav_window(job.audio_path, job.start_ms, job.end_ms))
    t0 = time.perf_counter()
    if samples.size < MIN_CHUNK_SAMPLES:
        return {"turns": [], "speakers": [], "processMs": 0}
    turns, _ = diarizer.run(samples, job.threshold, job.num_speakers)
    profiles = speaker_profiles(
        samples,
        turns,
        embedder.embed,
        max_pieces=job.max_pieces,
        max_piece_ms=job.max_piece_ms,
        max_print_ms=job.max_print_ms,
    )
    return {
        "turns": [turn_json(t, job.start_ms) for t in turns],
        "speakers": [profile_json(p) for p in profiles],
        "processMs": int((time.perf_counter() - t0) * 1000),
    }


@dataclass(frozen=True)
class EmbedJob:
    """POST /embed: the voice of one short recording, or a window of it."""

    audio_path: str
    start_ms: Optional[int] = None
    end_ms: Optional[int] = None


def embed_recording(_diarizer: Diarizer, embedder: Embedder, job: EmbedJob) -> dict:
    audio = _read(lambda: read_audio_window(job.audio_path, job.start_ms, job.end_ms, max_ms=EMBED_MAX_MS))
    return recording_voice(audio, embedder.embed)
