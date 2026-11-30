"""Pairs and jobs for the worker-process tests (test_procpool.py).

They run in the pool's worker processes, which import them by name: they must
live at module level in a module the workers can import (this one, on the
sys.path spawn hands them).
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

import numpy as np

from vd_diarize.core import Diarizer, Embedder
from vd_diarize.jobs import BadAudio

SR = 16_000
_pairs_made = 0


def make_fake_pair(threads: int) -> tuple[Any, Any]:
    """A pair that only says where and how it was made."""
    global _pairs_made
    _pairs_made += 1
    return {"threads": threads, "pid": os.getpid()}, {"made": _pairs_made}


def pair_info(diarizer: Any, embedder: Any, _arg: None) -> tuple[Any, Any]:
    return diarizer, embedder


def meet(_diarizer: Any, _embedder: Any, arg: tuple[str, int]) -> int:
    """Answers only once `count` jobs are inside at the same time: in turn, the first waits alone and fails."""
    folder, count = arg
    Path(folder, str(os.getpid())).write_text("in", encoding="ascii")
    deadline = time.monotonic() + 30
    while len(list(Path(folder).iterdir())) < count:
        if time.monotonic() > deadline:
            raise TimeoutError("the other job never came in: the jobs did not run side by side")
        time.sleep(0.02)
    return os.getpid()


def hold_gil(_diarizer: Any, _embedder: Any, n: int) -> int:
    """Pure C work that never lets go of the GIL, as sherpa-onnx's diarization does."""
    return sum(range(n))


def fail(_diarizer: Any, _embedder: Any, kind: str) -> None:
    if kind == "bad-audio":
        raise BadAudio("expected 16 kHz mono 16-bit audio, got 44100 Hz")
    if kind == "missing-model":
        raise FileNotFoundError("model missing: embedding.onnx (reinstall the speaker detection engine)")

    class Local(Exception):
        """A class inside a function cannot be pickled."""

    raise Local("cannot cross a pipe")


def die(_diarizer: Any, _embedder: Any, code: int) -> None:
    os._exit(code)


def sleep_in(_diarizer: Any, _embedder: Any, arg: tuple[str, float]) -> None:
    """Busy in a job (not reading its pipe) for `seconds`, once it has said so in `folder`."""
    folder, seconds = arg
    Path(folder, str(os.getpid())).write_text("in", encoding="ascii")
    time.sleep(seconds)


# ---- a fake sherpa for the real jobs, in a worker ------------------------------


class _Result:
    def __init__(self, start: float, end: float, speaker: int) -> None:
        self.start, self.end, self.speaker = start, end, speaker


class _Results(list):
    def sort_by_start_time(self) -> "_Results":
        return self


class MeetingDiarization:
    """One speaker over the whole window, answered only once another part is in
    as well (folder in VD_TEST_MEETING): two parts must run side by side."""

    def __init__(self, threshold: float, num_speakers: int) -> None:
        self.threshold, self.num_speakers = threshold, num_speakers

    def process(self, samples: np.ndarray) -> _Results:
        meet(None, None, (os.environ["VD_TEST_MEETING"], 2))
        return _Results([_Result(0.0, len(samples) / SR, 0)])


class FakeExtractor:
    """sherpa's embedding extractor: a print from the piece's loudness."""

    class _Stream:
        def __init__(self) -> None:
            self.samples = np.zeros(0, dtype=np.float32)

        def accept_waveform(self, _rate: int, samples: np.ndarray) -> None:
            self.samples = np.concatenate([self.samples, samples])

        def input_finished(self) -> None:
            pass

    def create_stream(self) -> "FakeExtractor._Stream":
        return FakeExtractor._Stream()

    def is_ready(self, stream: "FakeExtractor._Stream") -> bool:
        return stream.samples.size >= SR // 2

    def compute(self, stream: "FakeExtractor._Stream") -> list[float]:
        rms = float(np.sqrt(np.mean(stream.samples**2)))
        return [rms, 1.0, 0.5]


def make_meeting_pair(threads: int) -> tuple[Diarizer, Embedder]:
    return (
        Diarizer(threads, factory=lambda threshold, num_speakers: MeetingDiarization(threshold, num_speakers)),
        Embedder(threads, factory=FakeExtractor),
    )
