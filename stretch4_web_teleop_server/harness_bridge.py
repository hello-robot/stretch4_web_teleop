# stretch4_harness is an optional install, absent where the AI view is not offered.
# pyright: reportMissingImports=false
"""Bridge between web_teleop_server and stretch4_harness, run in its own process.

stretch4_harness has no server that takes a natural-language task: its agent loop is a
Python API (`ClaudeCliRunner.run`). web_teleop_server therefore starts this script with
its own Python, once it has found the stretch4_harness module there (see harness.py),
and talks to it over stdin and stdout, one JSON object per line. A separate process keeps
the harness's gateway, robot worker and model subprocesses out of the server.

This file must not import stretch4_web_teleop_server: it runs as a standalone script.

Requests, on stdin:

    {"op": "run", "id": str, "text": str}   start a task; one at a time
    {"op": "stop"}                           stop the task: kill the model, halt motion
    {"op": "reset"}                          forget the conversation
    {"op": "quit"}

Events, on stdout:

    {"event": "ready", "go", "backend", "model", "runner"}
    {"event": "started", "id"}
    {"event": "reasoning", "id", "turn", "text"}
    {"event": "tool_call", "id", "turn", "tool", "args"}
    {"event": "tool_result", "id", "turn", "tool", "elapsed_s", "is_error"}
    {"event": "image", "id", "path", "camera"}      a camera frame the model looked at
    {"event": "done", "id", "ok", "answer", "error", "turns", "tools_used", "cost_usd",
     "stopped"}                             a task past its time limit (max turns times
                                            the per-turn time) ends as on stop, but
                                            with ok false, stopped false and an error
    {"event": "reset"}
    {"event": "error", "message", "id"?}
    {"event": "log", "message"}
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import threading
import time
import types
from pathlib import Path
from typing import Any

SYSTEM_PROMPT = (
    "You are operating a Hello Robot Stretch 4 through the Stretch 4 Harness MCP tools, "
    "on behalf of a person using the robot's web interface, often from a phone. "
    "Always inspect status first. Never claim an action succeeded without evidence from "
    "tool outputs. Keep replies short: one or two plain sentences saying what you did "
    "and what you saw. If the person's request is unsafe or unclear, say so and stop."
)

LOOK_ARTIFACT = re.compile(r"^look_(\d+)_([A-Za-z0-9_]+)\.jpg$")
ARTIFACT_POLL_S = 0.3

_out_lock = threading.Lock()


def emit(event: str, **fields: Any) -> None:
    """Write one event line to stdout. Thread-safe."""
    line = json.dumps({"event": event, **fields}, default=str, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class ProcessCapture:
    """Stands in for the `subprocess` module inside stretch4_harness.runners.claude_cli.

    ClaudeCliRunner keeps the `claude -p` process in a local variable, so nothing outside
    run() can kill it. Swapping the module it sees for this one records each process it
    starts, which lets Stop end the model's turn at once, without changing the harness.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.current: subprocess.Popen | None = None

    def module(self) -> types.SimpleNamespace:
        def popen(*args: Any, **kwargs: Any) -> subprocess.Popen:
            proc = subprocess.Popen(*args, **kwargs)
            with self._lock:
                self.current = proc
            return proc

        return types.SimpleNamespace(
            Popen=popen,
            PIPE=subprocess.PIPE,
            DEVNULL=subprocess.DEVNULL,
            STDOUT=subprocess.STDOUT,
            TimeoutExpired=subprocess.TimeoutExpired,
            CalledProcessError=subprocess.CalledProcessError,
            run=subprocess.run,
        )

    def kill(self) -> bool:
        """Kill the running model process, if any. Returns whether there was one."""
        with self._lock:
            proc, self.current = self.current, None
        if proc is None or proc.poll() is not None:
            return False
        proc.kill()
        return True


class ArtifactWatcher(threading.Thread):
    """Reports each camera frame the model looks at while a task runs.

    The runner is given this directory as its view-frames directory, so the harness's MCP
    server writes every `look` frame there as look_<step>_<cam>.jpg; the frames themselves
    never reach the runner's events.
    """

    def __init__(self, artifacts_dir: Path, task_id: str) -> None:
        super().__init__(daemon=True)
        self.artifacts_dir = artifacts_dir
        self.task_id = task_id
        self.halt = threading.Event()
        self.seen: set[str] = set()
        if artifacts_dir.is_dir():
            self.seen = {p.name for p in artifacts_dir.glob("look_*.jpg")}

    def poll(self) -> None:
        if not self.artifacts_dir.is_dir():
            return
        for path in sorted(self.artifacts_dir.glob("look_*.jpg"), key=_mtime):
            if path.name in self.seen:
                continue
            self.seen.add(path.name)
            match = LOOK_ARTIFACT.match(path.name)
            emit(
                "image",
                id=self.task_id,
                path=str(path),
                camera=match.group(2) if match else "",
            )

    def run(self) -> None:
        while not self.halt.wait(ARTIFACT_POLL_S):
            self.poll()
        self.poll()


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


class Bridge:
    """One harness: its gateway, a stateful runner, and the task running on it."""

    def __init__(self, args: argparse.Namespace) -> None:
        import uvicorn
        from stretch4_harness.app import create_app
        from stretch4_harness.core.backend import MockRobotBackend
        from stretch4_harness.core.context import HarnessContext
        from stretch4_harness.core.logger import JsonlTraceLogger
        from stretch4_harness.runners import claude_cli
        from stretch4_harness.runners.claude_cli import ClaudeCliRunner

        self.args = args
        self.timeout_s = task_timeout(args.max_turns, args.turn_timeout)
        self.capture = ProcessCapture()
        claude_cli.subprocess = self.capture.module()  # type: ignore[attr-defined]

        log_root = Path(args.log_dir)
        self.logger = JsonlTraceLogger.for_session(log_root, prefix="webteleop")
        if args.backend == "live":
            from stretch4_harness.core.subprocess_backend import SubprocessRobotBackend

            backend: Any = SubprocessRobotBackend(live=True)
        else:
            backend = MockRobotBackend()
        self.ctx = HarnessContext(go=args.go, backend=backend, logger=self.logger)

        config = uvicorn.Config(
            create_app(self.ctx), host="127.0.0.1", port=args.port, log_level="warning"
        )
        self.server = uvicorn.Server(config)
        threading.Thread(target=self.server.run, daemon=True).start()
        for _ in range(100):
            if self.server.started:
                break
            time.sleep(0.05)
        if not self.server.started:
            raise RuntimeError(
                f"The harness gateway did not start on port {args.port}."
            )

        self.artifacts_dir = Path(self.logger.run_dir) / "artifacts"
        self.runner = ClaudeCliRunner(
            gateway_url=f"http://127.0.0.1:{args.port}",
            token=self.ctx.auth.token,
            # Without its shipped skills the harness still runs: point it at a directory
            # that does not exist rather than at "skills" in the working directory.
            skills_dir=Path(args.skills_dir)
            if args.skills_dir
            else log_root / "no_skills",
            # Memory and saved skills use the harness defaults under
            # $HELLO_FLEET_PATH/ai_harness/ so they are shared with every harness front end.
            log_dir=self.logger.run_dir,
            view_frames_dir=self.artifacts_dir,
            model=args.model or None,
            max_turns=args.max_turns,
            stateful=True,
            # The runner only applies this once the model's output has ended, so the
            # bridge enforces it itself while the task runs (see _time_out).
            timeout_s=self.timeout_s,
        )
        self._lock = threading.Lock()
        self._task: threading.Thread | None = None
        self._task_id: str | None = None
        self._stopping = False
        self._timed_out = False

    @property
    def busy(self) -> bool:
        return self._task is not None and self._task.is_alive()

    def start(self, task_id: str, text: str) -> None:
        text = (text or "").strip()
        if not text:
            emit("error", id=task_id, message="Empty task.")
            return
        with self._lock:
            if self.busy:
                emit("error", id=task_id, message="A task is already running.")
                return
            self._task_id = task_id
            self._stopping = False
            self._timed_out = False
            self.ctx.safety.paused = False
            self._task = threading.Thread(
                target=self._run, args=(task_id, text), daemon=True
            )
            self._task.start()

    def _run(self, task_id: str, text: str) -> None:
        emit("started", id=task_id)
        watcher = ArtifactWatcher(self.artifacts_dir, task_id)
        watcher.start()
        deadline = threading.Timer(self.timeout_s, self._time_out, args=(task_id,))
        deadline.daemon = True
        deadline.start()

        def on_event(event: dict[str, Any]) -> None:
            kind = str(event.get("kind") or "")
            if self._stopping or kind not in ("reasoning", "tool_call", "tool_result"):
                return
            fields = {k: v for k, v in event.items() if k != "kind"}
            emit(kind, id=task_id, **fields)

        result: Any = None
        failure = ""
        try:
            result = self.runner.run(
                text, SYSTEM_PROMPT, go=self.args.go, on_event=on_event
            )
        except Exception as err:  # noqa: BLE001 - reported to the operator
            failure = f"{type(err).__name__}: {err}"
        finally:
            deadline.cancel()
            # Report the frames the model looked at before saying the task is over.
            watcher.halt.set()
            watcher.join(timeout=2.0)
        timed_out = self._timed_out
        stopped = self._stopping and not timed_out
        if timed_out:
            failure = (
                f"Stopped after {format_duration(self.timeout_s)}, the time limit for "
                f"{self.args.max_turns} turns of {format_duration(self.args.turn_timeout)}."
            )
        if result is None:
            emit(
                "done",
                id=task_id,
                ok=False,
                answer="",
                error=failure,
                turns=0,
                tools_used=[],
                cost_usd=None,
                stopped=stopped,
            )
            return
        emit(
            "done",
            id=task_id,
            ok=bool(result.ok) and not stopped and not timed_out,
            answer=result.answer,
            error="Stopped." if stopped else failure or result.error,
            turns=result.turns,
            tools_used=list(result.tools_used),
            cost_usd=result.cost_usd,
            stopped=stopped,
        )

    def _time_out(self, task_id: str) -> None:
        """The task ran past its time limit: end it as Stop would."""
        with self._lock:
            if self._task_id != task_id or not self.busy:
                return
            self._timed_out = True
        emit("log", message=f"task {task_id} timed out after {self.timeout_s:.0f} s")
        self.stop()

    def stop(self) -> None:
        """Halt the robot and end the model's turn. Safe to call when idle."""
        self._stopping = self.busy
        # Refuse further motion first, so nothing the model sends next gets through.
        self.ctx.safety.paused = True
        try:
            self.ctx.safety.trigger_abort(reason="web_teleop_stop")
        except Exception as err:  # noqa: BLE001
            emit("log", message=f"abort failed: {err}")
        self.capture.kill()

    def reset(self) -> None:
        if self.busy:
            self.stop()
            if self._task is not None:
                self._task.join(timeout=5.0)
        self.runner.reset()
        emit("reset")

    def close(self) -> None:
        self.stop()
        self.server.should_exit = True
        try:
            self.logger.close()
        except Exception:  # noqa: BLE001
            pass


def task_timeout(max_turns: int, turn_timeout_s: float) -> float:
    """Wall-clock seconds a task may run: turn_timeout_s for each of its turns."""
    return max(1, max_turns) * max(1.0, turn_timeout_s)


def format_duration(seconds: float) -> str:
    """Seconds as the operator would say them: 45 s, 2 min, 16 h 40 min."""
    seconds = round(seconds)
    if seconds < 120:
        return f"{seconds} s"
    hours, minutes = divmod(seconds // 60, 60)
    if not hours:
        return f"{minutes} min"
    return f"{hours} h {minutes} min" if minutes else f"{hours} h"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--skills-dir", default="", help="the harness's shipped skills; none if empty"
    )
    parser.add_argument("--log-dir", required=True)
    parser.add_argument("--port", type=int, default=8089)
    parser.add_argument("--backend", choices=["live", "mock"], default="live")
    parser.add_argument("--model", default="")
    parser.add_argument("--max-turns", type=int, default=500)
    parser.add_argument(
        "--turn-timeout",
        type=float,
        default=120.0,
        help="seconds allowed per turn; a task is stopped after max-turns times this",
    )
    parser.add_argument("--go", action="store_true")
    args = parser.parse_args(argv)

    try:
        bridge = Bridge(args)
    except Exception as err:  # noqa: BLE001 - the server shows this to the operator
        emit("error", message=f"Harness failed to start: {type(err).__name__}: {err}")
        return 1
    emit("ready", go=args.go, backend=args.backend, model=args.model, runner="claude")

    try:
        for line in sys.stdin:
            try:
                request = json.loads(line)
            except ValueError:
                continue
            if not isinstance(request, dict):
                continue
            op = request.get("op")
            if op == "run":
                bridge.start(
                    str(request.get("id") or ""), str(request.get("text") or "")
                )
            elif op == "stop":
                bridge.stop()
            elif op == "reset":
                bridge.reset()
            elif op == "quit":
                break
    finally:
        bridge.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
