"""The speech map (POST /speech-regions): where speech is, in ms, for the
orchestrator to anchor transcript lines to (pipeline/segmentTiming.ts there).

The VAD itself is faster-whisper's bundled Silero model; these tests pin the
contract around it: sample offsets become milliseconds, the options are the
fine-grained ones (boundaries, not transcription chunks), and the endpoint
shape is what the orchestrator parses.
"""

from __future__ import annotations

import faster_whisper.vad as fw_vad
from fastapi.testclient import TestClient

import app.vad_service as vad_service
from app.main import app

RATE = 16000


def test_speech_regions_reports_milliseconds_with_fine_boundaries(monkeypatch):
    seen: dict = {}
    monkeypatch.setattr(vad_service, "_load_audio_samples", lambda path: [0.0] * (RATE * 60))

    def fake_stamps(audio, options, sampling_rate):
        seen["options"] = options
        seen["rate"] = sampling_rate
        return [
            {"start": RATE * 2, "end": RATE * 3 + RATE // 2},
            {"start": RATE * 44, "end": RATE * 46},
        ]

    monkeypatch.setattr(fw_vad, "get_speech_timestamps", fake_stamps)

    res = TestClient(app).post("/speech-regions", json={"audioPath": "/tmp/original_16k_mono.wav"})

    assert res.status_code == 200
    body = res.json()
    assert body["durationMs"] == 60_000
    assert body["regions"] == [
        {"startMs": 2000, "endMs": 3500},
        {"startMs": 44000, "endMs": 46000},
    ]
    # Finer than the transcription VAD (2000 ms silence / 400 ms pad): the
    # point is where speech starts and stops, not chunks to transcribe.
    assert seen["options"].min_silence_duration_ms == 300
    assert seen["options"].speech_pad_ms == 100
    assert seen["options"].threshold == 0.5
    assert seen["rate"] == RATE


def test_speech_regions_honours_requested_options(monkeypatch):
    seen: dict = {}
    monkeypatch.setattr(vad_service, "_load_audio_samples", lambda path: [0.0] * RATE)

    def fake_stamps(audio, options, sampling_rate):
        seen["options"] = options
        return []

    monkeypatch.setattr(fw_vad, "get_speech_timestamps", fake_stamps)

    res = TestClient(app).post(
        "/speech-regions",
        json={"audioPath": "/tmp/a.wav", "minSilenceMs": 500, "padMs": 50, "threshold": 0.35},
    )

    assert res.status_code == 200
    assert res.json() == {"durationMs": 1000, "regions": []}
    assert seen["options"].min_silence_duration_ms == 500
    assert seen["options"].speech_pad_ms == 50
    assert seen["options"].threshold == 0.35


# ---- Measured in blocks: the same map, without the whole file in memory ------
# The 27.8-hour join of Xuyên Không Về Đại Tống (a 3.2 GB WAV) failed with
# onnxruntime's "bad allocation" past 20 GB (claude-dubber, 2026-11-30).

import wave  # noqa: E402

import numpy as np  # noqa: E402


def _voice_like(seconds: float, seed: int = 7) -> np.ndarray:
    """Quiet noise with a few louder, modulated stretches, as float32 in [-1, 1]."""
    rng = np.random.default_rng(seed)
    n = int(seconds * RATE)
    audio = (rng.standard_normal(n) * 0.05).astype(np.float32)
    for start in (1.0, 6.5, 12.0):
        s = int(start * RATE)
        t = np.arange(min(int(2.5 * RATE), n - s))
        audio[s : s + len(t)] += (0.6 * np.sin(2 * np.pi * 170 * t / RATE) * np.abs(np.sin(2 * np.pi * 2.5 * t / RATE))).astype(np.float32)
    return np.clip(audio, -1, 1)


def _write_wav(path, audio: np.ndarray) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes((audio * 32767).astype("<i2").tobytes())


def _as_read(audio: np.ndarray) -> np.ndarray:
    """The samples as the WAV gives them back (16-bit), as float32."""
    return (audio * 32767).astype("<i2").astype(np.float32) / 32768.0


def test_probabilities_in_blocks_are_the_whole_files(tmp_path):
    audio = _voice_like(17.3)
    path = tmp_path / "original_16k_mono.wav"
    _write_wav(path, audio)
    read = _as_read(audio)
    padded = np.pad(read, (0, 512 - read.shape[0] % 512))
    whole = fw_vad.get_vad_model()(padded.copy()).reshape(-1)
    for batch in (10_000, 37, 5):
        with wave.open(str(path), "rb") as w:
            blocks = vad_service._speech_probs(vad_service._blocks(w, w.getnframes(), batch_windows=batch))
        assert np.array_equal(blocks, whole), batch


def test_a_length_already_a_multiple_of_the_window_is_padded_a_window_more(tmp_path):
    # faster-whisper pads 512 - n % 512 samples: a whole window when n is a multiple.
    audio = _voice_like(512 * 40 / RATE)
    path = tmp_path / "a.wav"
    _write_wav(path, audio)
    with wave.open(str(path), "rb") as w:
        blocks = list(vad_service._blocks(w, w.getnframes(), batch_windows=8))
    assert sum(len(b) for b, _ in blocks) == 512 * 41
    assert [last for _, last in blocks] == [False] * (len(blocks) - 1) + [True]


def test_timestamps_from_probabilities_are_faster_whispers(monkeypatch):
    rng = np.random.default_rng(3)
    for trial in range(12):
        windows = int(rng.integers(50, 900))
        # Runs of speech and silence, with noise around the thresholds.
        probs = np.repeat(rng.choice([0.05, 0.4, 0.45, 0.6, 0.95], size=windows // 10 + 1), 10)[:windows]
        probs = np.clip(probs + rng.normal(0, 0.08, size=windows), 0, 1).astype(np.float32)
        length = windows * 512 - int(rng.integers(1, 512))

        class Fake:
            def __call__(self, padded):
                assert len(padded) == windows * 512
                return probs.reshape(-1, 1)

        monkeypatch.setattr(fw_vad, "get_vad_model", lambda: Fake())
        for options in (
            fw_vad.VadOptions(threshold=0.5, min_silence_duration_ms=300, speech_pad_ms=100),
            fw_vad.VadOptions(threshold=0.35, min_silence_duration_ms=500, speech_pad_ms=50),
            fw_vad.VadOptions(threshold=0.5, min_silence_duration_ms=100, speech_pad_ms=200, max_speech_duration_s=3),
        ):
            expected = fw_vad.get_speech_timestamps(np.zeros(length, dtype=np.float32), options, sampling_rate=RATE)
            assert vad_service._timestamps(probs, length, options) == expected, (trial, options)


def test_the_endpoint_measures_a_wav_in_blocks_with_the_same_map(tmp_path, monkeypatch):
    audio = _voice_like(17.3)
    path = tmp_path / "original_16k_mono.wav"
    _write_wav(path, audio)
    options = fw_vad.VadOptions(threshold=0.5, min_silence_duration_ms=300, speech_pad_ms=100)
    expected = fw_vad.get_speech_timestamps(_as_read(audio), options, sampling_rate=RATE)
    assert expected, "the synthetic voice must make a region, or the maps compare nothing"
    calls = []
    real = vad_service._blocks
    monkeypatch.setattr(vad_service, "_blocks", lambda w, n, batch_windows=None: (calls.append(1), real(w, n, batch_windows))[1])
    # Small blocks: several model calls even for a short file.
    monkeypatch.setattr(vad_service, "BATCH_WINDOWS", 9)
    monkeypatch.setattr(vad_service, "_load_audio_samples", lambda p: (_ for _ in ()).throw(AssertionError("loaded whole")))

    res = TestClient(app).post("/speech-regions", json={"audioPath": str(path)})

    assert res.status_code == 200
    assert res.json()["regions"] == [
        {"startMs": round(s["start"] * 1000 / RATE), "endMs": round(s["end"] * 1000 / RATE)} for s in expected
    ]
    assert res.json()["durationMs"] == round(len(audio) * 1000 / RATE)
    assert calls == [1]
