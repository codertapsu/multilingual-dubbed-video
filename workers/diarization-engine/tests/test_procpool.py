"""The pairs in worker processes (procpool.py), with fake models: real processes,
real pipes. sherpa-onnx holds the GIL through a whole diarization, so threads
ran the parts of a long detection one after another (2026-11-30)."""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Iterator

import numpy as np
import pytest
from fastapi.testclient import TestClient

import procpool_fakes as fakes
from vd_diarize import app as app_mod
from vd_diarize.jobs import BadAudio
from vd_diarize.procpool import ProcessPool, WorkerDied

SR = 16_000
TESTS = Path(__file__).resolve().parent
ENGINE = TESTS.parent


@pytest.fixture
def pool() -> Iterator[ProcessPool]:
    p = ProcessPool(2, 3, fakes.make_fake_pair)
    yield p
    p.close()


def test_jobs_run_in_worker_processes_side_by_side(pool: ProcessPool, tmp_path: Path) -> None:
    with ThreadPoolExecutor(max_workers=2) as ex:
        pids = list(ex.map(lambda _: pool.call(fakes.meet, (str(tmp_path), 2)), range(2)))
    # In turn, the first would wait alone and time out.
    assert len(set(pids)) == 2 and os.getpid() not in pids
    assert pool.peak == 2 and pool.loaded == 2 and pool.busy == 0


def test_a_job_holding_the_gil_does_not_hold_the_engine(pool: ProcessPool) -> None:
    # What threads could not do: two GIL-bound jobs at once, this process free meanwhile.
    with ThreadPoolExecutor(max_workers=2) as ex:
        sums = list(ex.map(lambda n: pool.call(fakes.hold_gil, n), [2_000_000, 3_000_000]))
    assert sums == [sum(range(2_000_000)), sum(range(3_000_000))]


def test_a_worker_makes_its_pair_once_on_its_threads(pool: ProcessPool) -> None:
    first = pool.call(fakes.pair_info, None)
    again = pool.call(fakes.pair_info, None)
    # The worker used last goes first, its pair already made.
    assert first == again
    diarizer, embedder = first
    assert diarizer["threads"] == 3 and diarizer["pid"] != os.getpid() and embedder == {"made": 1}


def test_a_jobs_error_comes_back_as_itself(pool: ProcessPool) -> None:
    with pytest.raises(BadAudio, match="44100 Hz"):
        pool.call(fakes.fail, "bad-audio")
    with pytest.raises(FileNotFoundError, match="reinstall the speaker detection engine"):
        pool.call(fakes.fail, "missing-model")
    # One that cannot be pickled still says what it was.
    with pytest.raises(RuntimeError, match="Local: cannot cross a pipe"):
        pool.call(fakes.fail, "local")
    # The worker that raised is still there.
    assert pool.loaded == 1


def test_a_worker_that_dies_fails_only_its_request(pool: ProcessPool) -> None:
    dead = pool.call(fakes.pair_info, None)[0]["pid"]
    with pytest.raises(WorkerDied, match="exit code 3"):
        pool.call(fakes.die, 3)
    diarizer, _ = pool.call(fakes.pair_info, None)
    assert diarizer["pid"] != dead and pool.busy == 0


def test_close_stops_every_worker(tmp_path: Path) -> None:
    p = ProcessPool(2, 1, fakes.make_fake_pair)
    with ThreadPoolExecutor(max_workers=2) as ex:
        list(ex.map(lambda _: p.call(fakes.meet, (str(tmp_path), 2)), range(2)))
    workers = [w.process for w in p._workers if w is not None]  # noqa: SLF001 - the processes themselves
    assert len(workers) == 2
    p.close()
    assert all(not w.is_alive() for w in workers)
    with pytest.raises(RuntimeError, match="shutting down"):
        p.call(fakes.pair_info, None)


def test_an_idle_worker_is_stopped_and_a_busy_one_never(tmp_path: Path) -> None:
    p = ProcessPool(2, 1, fakes.make_fake_pair, idle_exit_s=60)
    try:
        first = p.call(fakes.pair_info, None)[0]["pid"]
        assert p.stop_idle() == 0  # used just now
        # A worker in a job is never stopped, however long ago it was last free.
        with ThreadPoolExecutor(max_workers=1) as ex:
            busy = ex.submit(p.call, fakes.sleep_in, (str(tmp_path), 1.5))
            while not list(tmp_path.iterdir()):
                time.sleep(0.01)
            assert p.stop_idle(now=time.monotonic() + 3_600) == 0
            busy.result()
        assert p.stop_idle(now=time.monotonic() + 61) == 1 and p.loaded == 0
        # The next request starts one again.
        assert p.call(fakes.pair_info, None)[0]["pid"] != first
    finally:
        p.close()


def test_idle_workers_stop_by_themselves() -> None:
    p = ProcessPool(1, 1, fakes.make_fake_pair, idle_exit_s=0.5)
    try:
        p.call(fakes.pair_info, None)
        deadline = time.monotonic() + 15
        while p.loaded and time.monotonic() < deadline:
            time.sleep(0.1)
        assert p.loaded == 0
    finally:
        p.close()


def _wait_for_exit(pid: int, seconds: float) -> bool:
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.WaitForSingleObject.restype = wintypes.DWORD
    k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    synchronize = 0x00100000
    handle = k.OpenProcess(synchronize, False, pid)
    if not handle:
        return True  # gone already
    try:
        return k.WaitForSingleObject(handle, int(seconds * 1000)) == 0
    finally:
        k.CloseHandle(handle)


@pytest.mark.skipif(sys.platform != "win32", reason="the job object is Windows'; elsewhere the engine closes the pool")
def test_workers_die_with_an_engine_killed_outright(tmp_path: Path) -> None:
    # The orchestrator stops the engine with TerminateProcess: no Python runs
    # in it, and a worker busy in a part never reads its pipe's end.
    folder = tmp_path / "in"
    folder.mkdir()
    engine = tmp_path / "engine.py"
    engine.write_text(
        textwrap.dedent(
            f"""
            import sys, threading, time
            sys.path[:0] = [{str(ENGINE)!r}, {str(TESTS)!r}]
            import procpool_fakes
            from vd_diarize.procpool import ProcessPool

            if __name__ == "__main__":
                pool = ProcessPool(2, 1, procpool_fakes.make_fake_pair)
                for _ in range(2):
                    threading.Thread(target=pool.call, args=(procpool_fakes.sleep_in, ({str(folder)!r}, 120)), daemon=True).start()
                while len(list(__import__("pathlib").Path({str(folder)!r}).iterdir())) < 2:
                    time.sleep(0.05)
                print(" ".join(map(str, pool.pids())), flush=True)
                time.sleep(120)
            """
        ),
        encoding="utf-8",
    )
    proc = subprocess.Popen([sys.executable, str(engine)], stdout=subprocess.PIPE, text=True)
    try:
        pids = [int(p) for p in proc.stdout.readline().split()]  # type: ignore[union-attr]
        assert len(pids) == 2
    finally:
        proc.kill()
        proc.wait(timeout=30)
    assert all(_wait_for_exit(pid, 15) for pid in pids)


# ---- through the engine's own handlers -----------------------------------------


def write_wav(path: Path, samples: np.ndarray) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


def test_two_parts_of_a_long_detection_run_in_two_processes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    meeting = tmp_path / "meeting"
    meeting.mkdir()
    monkeypatch.setenv("VD_TEST_MEETING", str(meeting))  # before the workers start: they inherit it
    p = ProcessPool(2, 2, fakes.make_meeting_pair)
    monkeypatch.setattr(app_mod, "_pool", p)
    f = tmp_path / "audio.wav"
    t = np.arange(8 * SR) / SR
    write_wav(f, (0.3 * np.sin(2 * np.pi * 140 * t)).astype(np.float32))

    with TestClient(app_mod.app) as client:

        def part(start: int) -> dict:
            r = client.post("/diarize-chunk", json={"audioPath": str(f), "startMs": start, "endMs": start + 4_000})
            assert r.status_code == 200, r.text
            return r.json()

        with ThreadPoolExecutor(max_workers=2) as ex:
            bodies = list(ex.map(part, [0, 4_000]))
        assert [b["turns"] for b in bodies] == [
            [{"startMs": 0, "endMs": 4_000, "speaker": 0}],
            [{"startMs": 4_000, "endMs": 8_000, "speaker": 0}],
        ]
        assert all(len(b["speakers"]) == 1 and b["speakers"][0]["print"] for b in bodies)
        assert client.get("/health").json()["pool"] == 2
        workers = [w.process for w in p._workers if w is not None]  # noqa: SLF001
        assert len(workers) == 2
    # The engine's shutdown takes its workers with it.
    assert all(not w.is_alive() for w in workers)


def test_bad_audio_is_still_the_requests_fault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p = ProcessPool(1, 1, fakes.make_fake_pair)
    monkeypatch.setattr(app_mod, "_pool", p)
    f = tmp_path / "stereo.wav"
    with wave.open(str(f), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(44_100)
        w.writeframes(b"\0\0" * 2 * 44_100)
    with TestClient(app_mod.app) as client:
        r = client.post("/diarize-chunk", json={"audioPath": str(f), "startMs": 0, "endMs": 1_000})
        assert r.status_code == 400 and "16 kHz mono" in r.json()["detail"]
