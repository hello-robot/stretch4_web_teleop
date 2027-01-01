"""The AI view's connection to stretch4_harness: text tasks in, progress and answers out.

stretch4_harness runs a cloud model (through `claude -p`) that drives the robot with MCP
tools. The AI view is offered when the `stretch4_harness` module is importable by this
server's Python. The manager starts harness_bridge.py under the same interpreter, in its
own process, and exchanges JSON lines with it. The bridge starts on the first task, not
with the server, because it launches the harness gateway and a robot worker.

Operator to robot (src/shared/commands.tsx):

    {"type": "getHarnessCapability"}
    {"type": "harnessRun", "id", "text"}
    {"type": "harnessStop"}
    {"type": "harnessReset"}

Robot to operator (src/shared/util.tsx):

    {"type": "harnessCapability", "available", "reason", "go", "backend", "model",
     "state": "idle" | "starting" | "ready" | "running"}
    {"type": "harnessEvent", "event", ...}   the bridge's events, see harness_bridge.py;
                                             "image" events carry a base64 "jpeg" thumbnail
                                             instead of a path
"""

from __future__ import annotations

import asyncio
import base64
import importlib.machinery
import importlib.util
import json
import logging
import os
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

HARNESS_COMMANDS = frozenset(
    {"getHarnessCapability", "harnessRun", "harnessStop", "harnessReset"}
)
BRIDGE_SCRIPT = Path(__file__).with_name("harness_bridge.py")
BRIDGE_EVENTS = frozenset(
    {
        "ready",
        "started",
        "reasoning",
        "tool_call",
        "tool_result",
        "image",
        "done",
        "reset",
        "error",
    }
)
MAX_TEXT_CHARS = 4000
"""Longest task text passed on, and longest reasoning or answer text sent back."""
THUMBNAIL_MAX_DIM = 480
THUMBNAIL_MAX_BYTES = 48_000
"""Largest JPEG sent to the operator. The data channel carries it as one message, and
browsers only promise 64 KiB per message; base64 adds a third."""
QUIT_TIMEOUT_S = 3.0
HARNESS_MODULE = "stretch4_harness"


@dataclass(frozen=True)
class HarnessAvailability:
    """Whether the AI view can be offered, and if not, why."""

    available: bool
    reason: str = ""
    python: Path | None = None
    claude_bin: str | None = None
    skills_dir: Path | None = None
    """The harness's shipped skills, when installed from a checkout that has them."""


def find_claude(which: Callable[[str], str | None] = shutil.which) -> str | None:
    """The `claude` CLI the harness runner needs.

    A server started by systemd often has no ~/.local/bin on PATH, where the installer
    puts it, so look there too.
    """
    found = which("claude")
    if found:
        return found
    local = Path.home() / ".local" / "bin" / "claude"
    return str(local) if local.exists() else None


def find_skills(spec: importlib.machinery.ModuleSpec) -> Path | None:
    """The shipped skills directory of an installed stretch4_harness, if there is one.

    The skills are not part of the package: they sit at the root of its checkout, which
    an editable install (src/stretch4_harness) keeps next to the module.
    """
    if not spec.origin:
        return None
    package_dir = Path(spec.origin).resolve().parent
    for candidate in (package_dir / "skills", package_dir.parent.parent / "skills"):
        if candidate.is_dir():
            return candidate
    return None


def detect_harness(
    which: Callable[[str], str | None] = shutil.which,
    find_spec: Callable[[str], importlib.machinery.ModuleSpec | None] = (
        importlib.util.find_spec
    ),
) -> HarnessAvailability:
    """Check whether this server's Python can import stretch4_harness.

    Only looks the module up; importing it is left to the bridge.

    Args:
        which: shutil.which, replaceable in tests.
        find_spec: importlib.util.find_spec, replaceable in tests.

    Returns:
        Its availability, with the interpreter to run the bridge under when available.
    """
    # Drop the finders' cached directory listings, so an install made while the server
    # runs is seen.
    importlib.invalidate_caches()
    try:
        spec = find_spec(HARNESS_MODULE)
    except (ImportError, ValueError):
        spec = None
    if spec is None:
        return HarnessAvailability(
            False,
            f"The {HARNESS_MODULE} Python module is not installed for {sys.executable}",
        )
    claude_bin = find_claude(which)
    if claude_bin is None:
        return HarnessAvailability(
            False,
            "The claude CLI, which the harness runs its model with, is not installed",
        )
    return HarnessAvailability(
        True, "", Path(sys.executable), claude_bin, find_skills(spec)
    )


def bridge_command(
    availability: HarnessAvailability,
    log_dir: Path,
    *,
    port: int,
    backend: str,
    model: str,
    max_turns: int,
    turn_timeout_s: float = 120.0,
    go: bool,
) -> list[str]:
    """The command line that starts harness_bridge.py."""
    assert availability.python is not None
    cmd = [
        str(availability.python),
        str(BRIDGE_SCRIPT),
        "--log-dir",
        str(log_dir),
        "--port",
        str(port),
        "--backend",
        backend,
        "--max-turns",
        str(max_turns),
        "--turn-timeout",
        str(turn_timeout_s),
    ]
    if availability.skills_dir is not None:
        cmd += ["--skills-dir", str(availability.skills_dir)]
    if model:
        cmd += ["--model", model]
    if go:
        cmd.append("--go")
    return cmd


def clip(text: Any, limit: int = MAX_TEXT_CHARS) -> str:
    """Text cut to a length the operator's feed can show."""
    text = "" if text is None else str(text)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def operator_event(event: dict) -> dict | None:
    """Turn a bridge event into the operator's harnessEvent, or None to drop it.

    Image events are not handled here: their file becomes a thumbnail first.
    """
    name = event.get("event")
    if name not in BRIDGE_EVENTS or name == "image":
        return None
    message: dict[str, Any] = {"type": "harnessEvent", "event": name}
    for key in (
        "id",
        "turn",
        "tool",
        "elapsed_s",
        "is_error",
        "ok",
        "turns",
        "stopped",
        "go",
        "backend",
        "model",
    ):
        if key in event:
            message[key] = event[key]
    if "text" in event:
        message["text"] = clip(event["text"])
    if "answer" in event:
        message["answer"] = clip(event["answer"])
    if "error" in event:
        message["error"] = clip(event["error"], 600)
    if "message" in event:
        message["message"] = clip(event["message"], 600)
    if "args" in event:
        args = event["args"] if isinstance(event["args"], dict) else {}
        # Tool arguments are small numbers and names; keep the feed readable.
        message["args"] = {str(k): v for k, v in list(args.items())[:8]}
    if "tools_used" in event and isinstance(event["tools_used"], list):
        message["tools_used"] = [str(t) for t in event["tools_used"][:32]]
    if "cost_usd" in event and isinstance(event["cost_usd"], (int, float)):
        message["cost_usd"] = float(event["cost_usd"])
    return message


def jpeg_thumbnail(path: Path) -> bytes | None:
    """A JPEG of the frame small enough for one data channel message, or None."""
    try:
        data = path.read_bytes()
    except OSError:
        return None
    try:
        import cv2  # noqa: PLC0415 - optional; only the AI view needs it
        import numpy as np  # noqa: PLC0415
    except ImportError:
        return data if len(data) <= THUMBNAIL_MAX_BYTES else None
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return None
    height, width = image.shape[:2]
    scale = min(1.0, THUMBNAIL_MAX_DIM / max(height, width))
    if scale < 1.0:
        image = cv2.resize(
            image,
            (int(width * scale), int(height * scale)),
            interpolation=cv2.INTER_AREA,
        )
    for quality in (72, 60, 45, 30):
        ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])
        if ok and len(encoded) <= THUMBNAIL_MAX_BYTES:
            return encoded.tobytes()
    return None


class HarnessManager:
    """Runs the harness bridge for the operator and relays its events.

    Args:
        emit: Sends an application message to the operator; called on the loop.
        log_dir: Where the harness writes its traces and the frames its model looks at.
        go: Let the harness move the robot.
        backend: live or mock.
        model: Model name for the runner, or empty for its default.
        max_turns: Cap on the model's turns per task.
        turn_timeout_s: Seconds allowed per turn; a task is stopped after max_turns
            times this.
        port: Loopback port for the harness gateway.
        on_task_start: Called on the loop when a task is sent, to stop teleop motion so
            the harness is not fighting the operator's last command.
    """

    def __init__(
        self,
        emit: Callable[[dict], None],
        log_dir: Path,
        *,
        go: bool = True,
        backend: str = "live",
        model: str = "",
        max_turns: int = 500,
        turn_timeout_s: float = 120.0,
        port: int = 8089,
        on_task_start: Callable[[], None] | None = None,
    ) -> None:
        self._emit = emit
        self.log_dir = log_dir
        self.go = go
        self.backend = backend
        self.model = model
        self.max_turns = max_turns
        self.turn_timeout_s = turn_timeout_s
        self.port = port
        self._on_task_start = on_task_start
        self._availability: HarnessAvailability | None = None
        self._proc: asyncio.subprocess.Process | None = None
        self._ready = asyncio.Event()
        self._starting: asyncio.Task | None = None
        self._readers: list[asyncio.Task] = []
        self._running_id: str | None = None
        self._pending: list[dict] = []

    # ------------------------------------------------------------------ state

    @property
    def availability(self) -> HarnessAvailability:
        if self._availability is None or not self._availability.available:
            # Check again until it is there: it may be installed while the server runs.
            self._availability = detect_harness()
        return self._availability

    @property
    def state(self) -> str:
        if self._running_id is not None:
            return "running"
        if self._proc is not None and self._ready.is_set():
            return "ready"
        if self._proc is not None or self._starting is not None:
            return "starting"
        return "idle"

    def capability(self) -> dict:
        availability = self.availability
        return {
            "type": "harnessCapability",
            "available": availability.available,
            "reason": availability.reason,
            "go": self.go,
            "backend": self.backend,
            "model": self.model,
            "state": self.state,
        }

    # --------------------------------------------------------------- commands

    def handle(self, message: dict) -> None:
        """Handle one harness command from the operator. Call on the loop."""
        kind = message.get("type")
        if kind == "getHarnessCapability":
            self._emit(self.capability())
        elif kind == "harnessRun":
            self._run(
                str(message.get("id") or ""), clip(message.get("text"), MAX_TEXT_CHARS)
            )
        elif kind == "harnessStop":
            self.stop()
        elif kind == "harnessReset":
            self._send({"op": "reset"})

    def _run(self, task_id: str, text: str) -> None:
        if not self.availability.available:
            self._emit_event("error", id=task_id, message=self.availability.reason)
            return
        if not text.strip():
            return
        if self._running_id is not None:
            self._emit_event("error", id=task_id, message="A task is already running.")
            return
        if self._on_task_start is not None:
            self._on_task_start()
        self._running_id = task_id
        self._send({"op": "run", "id": task_id, "text": text})
        self._emit(self.capability())

    def stop(self) -> None:
        """Stop the running task, if any: the model's turn ends and the robot halts."""
        if self._proc is None:
            self._pending = [r for r in self._pending if r.get("op") != "run"]
            if self._running_id is not None:
                self._emit_event(
                    "done",
                    id=self._running_id,
                    ok=False,
                    answer="",
                    error="Stopped.",
                    turns=0,
                    stopped=True,
                )
                self._running_id = None
            return
        self._send({"op": "stop"})

    def on_operator_left(self) -> None:
        """The operator went away. Nobody is watching the harness, so stop it."""
        if self._running_id is not None:
            logger.info("Operator left; stopping the harness task")
            self.stop()

    # ----------------------------------------------------------------- bridge

    def _send(self, request: dict) -> None:
        if self._proc is None or not self._ready.is_set():
            self._pending.append(request)
            if self._proc is None and self._starting is None:
                self._starting = asyncio.ensure_future(self._start_bridge())
            return
        self._write(request)

    def _write(self, request: dict) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.stdin.is_closing():
            return
        proc.stdin.write((json.dumps(request) + "\n").encode())

    async def _start_bridge(self) -> None:
        availability = self.availability
        try:
            if not availability.available:
                self._fail(availability.reason)
                return
            self.log_dir.mkdir(parents=True, exist_ok=True)
            env = dict(os.environ)
            if availability.claude_bin:
                bin_dir = str(Path(availability.claude_bin).parent)
                env["PATH"] = bin_dir + os.pathsep + env.get("PATH", "")
            # The bridge keeps this process's environment, PYTHONPATH included, so it
            # imports the same stretch4_harness that detect_harness found.
            cmd = bridge_command(
                availability,
                self.log_dir,
                port=self.port,
                backend=self.backend,
                model=self.model,
                max_turns=self.max_turns,
                turn_timeout_s=self.turn_timeout_s,
                go=self.go,
            )
            logger.info("Starting the harness bridge: %s", " ".join(cmd))
            self._emit(self.capability())
            try:
                self._proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=str(self.log_dir),
                    env=env,
                    limit=1 << 20,
                )
            except OSError as err:
                self._fail(f"Could not start the harness: {err}")
                return
            self._readers = [
                asyncio.ensure_future(self._read_events(self._proc)),
                asyncio.ensure_future(self._read_stderr(self._proc)),
            ]
        finally:
            self._starting = None

    async def _read_events(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stdout is not None
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                await self._on_bridge_event(event)
        code = await proc.wait()
        if self._proc is proc:
            self._proc = None
            self._ready.clear()
            logger.warning("The harness bridge exited with code %s", code)
            self._fail(f"The harness stopped (exit code {code}).")

    async def _read_stderr(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stderr is not None
        while True:
            line = await proc.stderr.readline()
            if not line:
                return
            logger.info("harness: %s", line.decode(errors="replace").rstrip())

    async def _on_bridge_event(self, event: dict) -> None:
        name = event.get("event")
        if name == "log":
            logger.info("harness: %s", event.get("message"))
            return
        if name == "ready":
            self._ready.set()
            pending, self._pending = self._pending, []
            for request in pending:
                self._write(request)
        elif name == "done" and event.get("id") == self._running_id:
            self._running_id = None
        elif (
            name == "error" and event.get("id") and event.get("id") == self._running_id
        ):
            self._running_id = None
        if name == "image":
            await self._relay_image(event)
        else:
            message = operator_event(event)
            if message is not None:
                self._emit(message)
        if name in ("ready", "done", "error"):
            self._emit(self.capability())

    async def _relay_image(self, event: dict) -> None:
        path = Path(str(event.get("path") or ""))
        jpeg = await asyncio.get_running_loop().run_in_executor(
            None, jpeg_thumbnail, path
        )
        message: dict[str, Any] = {
            "type": "harnessEvent",
            "event": "image",
            "id": event.get("id"),
            "camera": str(event.get("camera") or ""),
        }
        if jpeg is not None:
            message["jpeg"] = base64.b64encode(jpeg).decode("ascii")
        self._emit(message)

    def _fail(self, reason: str) -> None:
        """Report that the harness is unavailable for now and drop queued work."""
        self._pending.clear()
        task_id, self._running_id = self._running_id, None
        self._emit_event("error", id=task_id, message=reason)
        self._emit(self.capability())

    def _emit_event(self, name: str, **fields: Any) -> None:
        message = operator_event({"event": name, **fields})
        if message is not None:
            self._emit(message)

    async def close(self) -> None:
        """Stop any task and end the bridge."""
        proc, self._proc = self._proc, None
        self._ready.clear()
        if self._starting is not None:
            self._starting.cancel()
        if proc is not None and proc.returncode is None:
            try:
                if proc.stdin is not None and not proc.stdin.is_closing():
                    proc.stdin.write(b'{"op": "quit"}\n')
                    await proc.stdin.drain()
                await asyncio.wait_for(proc.wait(), QUIT_TIMEOUT_S)
            except (asyncio.TimeoutError, ConnectionError, OSError):
                proc.kill()
                await proc.wait()
        for task in self._readers:
            task.cancel()
