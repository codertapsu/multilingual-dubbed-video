"""The engine's model pairs, each in a process of its own.

sherpa-onnx 2.0.1 holds Python's lock (the GIL) for the whole of a
diarization. Measured 2026-11-30: a pure-Python counter in another thread fell
from 40 M/s to 0.18 M/s while one ran, and 2 parts in threads took twice as
long as one (4 parts: 4.5 times). The thread pool of 0.19-0.24 therefore ran a
long detection's "parallel" parts one after another: 1, 2 and 4 at once made
0.66, 0.71 and 0.76 parts a minute. In processes, each with its own GIL, the
same work made 0.54, 0.88 and 1.08 (Xuyen Khong's audio, 10-minute parts,
3 threads a pair, i5-13400F). A 167-part series detects in half the time.
Beside TranslateGemma 27B, two processes cost it what one did (2.2 against
2.4 tokens a second, 3.6 alone) and detected 0.90 parts a minute against 0.50.

A worker is spawned on first use and keeps its pair loaded. A request borrows
a free worker, sends it the job (jobs.py: a plain function of the pair and a
small picklable argument) and waits for the answer. A worker that dies
mid-job fails that request only, and a new one replaces it on the next.

A worker holds 450-550 MB once it has done a 10-minute part, 530-700 MB at its
peak (the same measurement), and the engine is never stopped while the app
runs. So a worker left idle for IDLE_EXIT_S is stopped; the next request
starts one again in about a second. A long detection keeps them busy.

The workers must never outlive the engine: each holds its models and its part
in memory, and a leftover one would keep the pack's files in use. The
orchestrator stops the engine with SIGTERM, which on Windows is
TerminateProcess: no Python runs. So on Windows every worker joins a job object
that kills its processes when its last handle closes, and only the engine
holds that handle. Elsewhere the engine closes the pool when it shuts down,
and a worker left behind exits when its pipe closes (after the part it is on).
"""

from __future__ import annotations

import logging
import multiprocessing as mp
import pickle
import queue
import sys
import threading
import time
import traceback
from multiprocessing.connection import Connection
from typing import Any, Callable, Optional, TypeVar

log = logging.getLogger("vd_diarize")

A = TypeVar("A")
R = TypeVar("R")

# A worker idle this long is stopped, its memory given back.
IDLE_EXIT_S = 300.0

Pair = tuple[Any, Any]


class WorkerDied(RuntimeError):
    """The worker on a request stopped before it answered (killed, out of memory, a native crash)."""


def _portable(exc: BaseException) -> BaseException:
    """`exc` when it survives the pipe, else a RuntimeError that says what it was."""
    try:
        pickle.loads(pickle.dumps(exc))
        return exc
    except Exception:  # noqa: BLE001 - any exception at all must reach the request
        return RuntimeError(f"{type(exc).__name__}: {exc}")


def _serve(conn: Connection, threads: int, make_pair: Callable[[int], Pair]) -> None:
    """A worker: make its pair on the first job, then run jobs until the pipe closes."""
    pair: Optional[Pair] = None
    while True:
        try:
            message = conn.recv()
        except (EOFError, OSError):
            return  # the engine is gone
        if message is None:
            return
        job, arg = message
        try:
            if pair is None:
                pair = make_pair(threads)
            reply: tuple = ("ok", job(pair[0], pair[1], arg), "")
        except Exception as exc:  # noqa: BLE001 - every failure goes back to the request
            reply = ("error", _portable(exc), traceback.format_exc())
        try:
            conn.send(reply)
        except (EOFError, OSError):
            return


class _Worker:
    def __init__(self, process: Any, conn: Connection) -> None:
        self.process = process
        self.conn = conn

    def run(self, job: Callable[[Any, Any, A], R], arg: A) -> R:
        try:
            self.conn.send((job, arg))
            status, value, worker_trace = self.conn.recv()
        except (EOFError, OSError) as exc:
            self.process.join(timeout=5)
            raise WorkerDied(f"the speaker detection worker stopped (exit code {self.process.exitcode})") from exc
        if status == "error":
            if worker_trace and hasattr(value, "add_note"):
                value.add_note(f"in the worker process:\n{worker_trace}")
            raise value
        return value

    def stop(self, timeout: float) -> None:
        if self.process.is_alive():
            self.process.terminate()
        self.process.join(timeout=timeout)
        try:
            self.conn.close()
        except OSError:
            pass


class ProcessPool:
    """`size` worker processes, each with one (diarizer, embedder) pair made by
    `make_pair(threads)` on its first job. `call(job, arg)` runs `job(diarizer,
    embedder, arg)` in a free worker and returns its result or raises its
    exception; it blocks while every worker is busy. `make_pair`, `job` and
    `arg` cross to the worker by pickle: functions at module level, plain data.
    """

    def __init__(
        self,
        size: int,
        threads: int,
        make_pair: Callable[[int], Pair],
        context: Any = None,
        idle_exit_s: float = IDLE_EXIT_S,
    ) -> None:
        self.size = max(1, int(size))
        self.threads = max(1, int(threads))
        self._make_pair = make_pair
        self._idle_exit_s = idle_exit_s
        # spawn everywhere: forking a process that runs threads (the web
        # server's) can copy a held lock into the child.
        self._ctx = context or mp.get_context("spawn")
        self._workers: list[Optional[_Worker]] = [None] * self.size
        self._in_use = [False] * self.size
        self._last_used = [0.0] * self.size
        # Last in, first out: the worker used last (warm, loaded) goes first.
        self._free: queue.LifoQueue[int] = queue.LifoQueue()
        for slot in reversed(range(self.size)):
            self._free.put(slot)
        self._lock = threading.Lock()
        self._busy = 0
        self._peak = 0
        self._closed = False
        self._job_object = _kill_on_close_job() if sys.platform == "win32" else None
        self._reaper: Optional[threading.Thread] = None
        self._wake = threading.Event()

    @property
    def busy(self) -> int:
        return self._busy

    @property
    def peak(self) -> int:
        """The most workers that were ever busy at once (for tests)."""
        return self._peak

    @property
    def loaded(self) -> int:
        return sum(1 for w in self._workers if w is not None and w.process.is_alive())

    def pids(self) -> list[int]:
        """The live workers' process ids (for tests)."""
        return [w.process.pid for w in self._workers if w is not None and w.process.is_alive()]

    def call(self, job: Callable[[Any, Any, A], R], arg: A) -> R:
        slot = self._free.get()
        try:
            with self._lock:
                if self._closed:
                    raise RuntimeError("speaker detection is shutting down")
                # Marked under the lock, so the idle check never stops this one.
                self._in_use[slot] = True
                worker = self._workers[slot]
                self._busy += 1
                self._peak = max(self._peak, self._busy)
            try:
                if worker is None or not worker.process.is_alive():
                    worker = self._spawn()
                    with self._lock:
                        closing = self._closed
                        if not closing:
                            self._workers[slot] = worker
                    if closing:  # closed while it started: it must not stay behind
                        worker.stop(1.0)
                        raise RuntimeError("speaker detection is shutting down")
                try:
                    return worker.run(job, arg)
                except WorkerDied:
                    with self._lock:
                        if self._workers[slot] is worker:
                            self._workers[slot] = None
                    worker.stop(1.0)  # its pipe too; and a worker whose pipe broke while it lived
                    raise
            finally:
                with self._lock:
                    self._busy -= 1
                    self._in_use[slot] = False
                    self._last_used[slot] = time.monotonic()
        finally:
            self._free.put(slot)

    def stop_idle(self, now: Optional[float] = None) -> int:
        """Stop the workers nobody has used for the idle time; how many."""
        now = time.monotonic() if now is None else now
        idle: list[_Worker] = []
        with self._lock:
            for slot, worker in enumerate(self._workers):
                if worker is not None and not self._in_use[slot] and now - self._last_used[slot] >= self._idle_exit_s:
                    idle.append(worker)
                    self._workers[slot] = None
        for worker in idle:
            worker.stop(5.0)
        return len(idle)

    def _watch_idle(self) -> None:
        while not self._wake.wait(min(30.0, max(1.0, self._idle_exit_s / 4))):
            try:
                self.stop_idle()
            except Exception:  # noqa: BLE001 - the next round tries again
                log.warning("could not stop an idle speaker detection worker", exc_info=True)

    def close(self, timeout: float = 5.0) -> None:
        """Stop every worker, busy or not: they hold nothing that needs saving."""
        with self._lock:
            self._closed = True
            workers = [w for w in self._workers if w is not None]
            self._workers = [None] * self.size
        self._wake.set()
        for w in workers:
            w.stop(timeout)

    def _spawn(self) -> _Worker:
        parent, child = self._ctx.Pipe(duplex=True)
        process = self._ctx.Process(
            target=_serve,
            args=(child, self.threads, self._make_pair),
            daemon=True,
            name="vd-diarize-worker",
        )
        process.start()
        # Only the worker holds its end now, so a worker that dies reads as EOF here.
        child.close()
        if self._job_object is not None and not _join_job(self._job_object, process.pid):
            log.warning("speaker detection worker %s could not join the engine's job object", process.pid)
        with self._lock:
            if self._reaper is None and self._idle_exit_s > 0:
                self._reaper = threading.Thread(target=self._watch_idle, name="vd-diarize-idle", daemon=True)
                self._reaper.start()
        return _Worker(process, parent)


# ---- Windows: workers die with the engine -------------------------------------

_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
_PROCESS_TERMINATE = 0x0001
_PROCESS_SET_QUOTA = 0x0100


def _kernel32() -> Any:
    import ctypes
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    k.CreateJobObjectW.restype = wintypes.HANDLE
    k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k.SetInformationJobObject.restype = wintypes.BOOL
    k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k.OpenProcess.restype = wintypes.HANDLE
    k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k.AssignProcessToJobObject.restype = wintypes.BOOL
    k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k.CloseHandle.restype = wintypes.BOOL
    k.CloseHandle.argtypes = [wintypes.HANDLE]
    return k


def _kill_on_close_job() -> Optional[int]:
    """A job object that kills its processes when its last handle closes. This
    engine keeps the only handle (not inheritable) until it ends, however it
    ends. None if Windows refuses: the workers then still exit when their pipe
    closes."""
    try:
        import ctypes
        from ctypes import wintypes

        class IoCounters(ctypes.Structure):
            _fields_ = [
                (name, ctypes.c_ulonglong)
                for name in (
                    "ReadOperationCount",
                    "WriteOperationCount",
                    "OtherOperationCount",
                    "ReadTransferCount",
                    "WriteTransferCount",
                    "OtherTransferCount",
                )
            ]

        class BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimits),
                ("IoInfo", IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        k = _kernel32()
        job = k.CreateJobObjectW(None, None)
        if not job:
            return None
        info = ExtendedLimits()
        info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k.SetInformationJobObject(job, _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(info), ctypes.sizeof(info)):
            k.CloseHandle(job)
            return None
        return int(job)
    except Exception:  # noqa: BLE001 - never stop the engine over this
        log.warning("no job object for the speaker detection workers", exc_info=True)
        return None


def _join_job(job: int, pid: int) -> bool:
    """Put process `pid` in `job`, once it has started. The engine itself runs
    in the orchestrator's job (libuv's), which lets the processes the engine
    starts break away silently: a worker belongs to no job until it is put in
    this one."""
    try:
        k = _kernel32()
        handle = k.OpenProcess(_PROCESS_SET_QUOTA | _PROCESS_TERMINATE, False, pid)
        if not handle:
            return False
        try:
            return bool(k.AssignProcessToJobObject(job, handle))
        finally:
            k.CloseHandle(handle)
    except Exception:  # noqa: BLE001
        return False
