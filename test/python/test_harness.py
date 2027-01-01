"""Tests of the AI view's harness connection (stretch4_web_teleop_server/harness.py and
harness_bridge.py).

Most run anywhere. test_bridge_against_the_real_harness also needs the stretch4_harness
module importable by the Python running the tests (for instance, run pytest with the
harness checkout's .venv python); it runs the real bridge and harness on the mock robot,
with a fake `claude` CLI, so no model, network or robot is used.
"""

import asyncio
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import textwrap
import time

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from stretch4_web_teleop_server import harness as harness_module  # noqa: E402
from stretch4_web_teleop_server.harness import (  # noqa: E402
    BRIDGE_SCRIPT,
    HarnessAvailability,
    HarnessManager,
    bridge_command,
    clip,
    detect_harness,
    operator_event,
)
from stretch4_web_teleop_server.harness_bridge import (  # noqa: E402
    format_duration,
    task_timeout,
)

HAS_HARNESS = importlib.util.find_spec("stretch4_harness") is not None


def has_claude(_):
    return "/usr/bin/claude"


def module_at(origin: pathlib.Path):
    """A find_spec that reports stretch4_harness installed at origin."""
    spec = importlib.machinery.ModuleSpec("stretch4_harness", None, origin=str(origin))
    return lambda name: spec if name == "stretch4_harness" else None


def make_checkout(root: pathlib.Path, skills: bool = True) -> pathlib.Path:
    """A src-layout checkout, as an editable install leaves it; returns __init__.py."""
    package = root / "src" / "stretch4_harness"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("")
    if skills:
        (root / "skills").mkdir()
    return package / "__init__.py"


# ------------------------------------------------------------------- detection


def test_detect_reports_a_missing_module():
    missing = detect_harness(which=has_claude, find_spec=lambda _: None)
    assert not missing.available
    assert "stretch4_harness Python module is not installed" in missing.reason

    def broken(_):
        raise ImportError("bad parent package")

    assert not detect_harness(which=has_claude, find_spec=broken).available


def test_detect_runs_the_bridge_under_this_python(tmp_path):
    origin = make_checkout(tmp_path / "h")
    found = detect_harness(which=has_claude, find_spec=module_at(origin))
    assert found.available
    assert found.python == pathlib.Path(sys.executable)
    assert found.skills_dir == (tmp_path / "h" / "skills").resolve()


def test_detect_without_shipped_skills(tmp_path):
    origin = make_checkout(tmp_path / "h", skills=False)
    found = detect_harness(which=has_claude, find_spec=module_at(origin))
    assert found.available and found.skills_dir is None


def test_detect_needs_the_claude_cli(tmp_path, monkeypatch):
    origin = make_checkout(tmp_path / "h")
    monkeypatch.setattr(pathlib.Path, "home", lambda: tmp_path / "home")
    reason = detect_harness(which=lambda _: None, find_spec=module_at(origin)).reason
    assert "claude CLI" in reason

    found = detect_harness(
        which=lambda _: "/opt/bin/claude", find_spec=module_at(origin)
    )
    assert found.available
    assert found.claude_bin == "/opt/bin/claude"


def test_detect_finds_claude_in_local_bin_off_path(tmp_path, monkeypatch):
    origin = make_checkout(tmp_path / "h")
    home = tmp_path / "home"
    (home / ".local" / "bin").mkdir(parents=True)
    (home / ".local" / "bin" / "claude").write_text("")
    monkeypatch.setattr(pathlib.Path, "home", lambda: home)
    found = detect_harness(which=lambda _: None, find_spec=module_at(origin))
    assert found.available
    assert found.claude_bin == str(home / ".local" / "bin" / "claude")


def test_bridge_command_passes_skills_only_when_found(tmp_path):
    bare = HarnessAvailability(True, "", pathlib.Path(sys.executable), "/bin/claude")
    options = dict(port=8089, backend="mock", model="", max_turns=5, go=False)
    assert "--skills-dir" not in bridge_command(bare, tmp_path, **options)
    skilled = HarnessAvailability(
        True, "", pathlib.Path(sys.executable), "/bin/claude", tmp_path / "skills"
    )
    cmd = bridge_command(skilled, tmp_path, **options)
    assert cmd[cmd.index("--skills-dir") + 1] == str(tmp_path / "skills")


def test_bridge_command_passes_the_turn_limits(tmp_path):
    bare = HarnessAvailability(True, "", pathlib.Path(sys.executable), "/bin/claude")
    cmd = bridge_command(
        bare,
        tmp_path,
        port=8089,
        backend="mock",
        model="",
        max_turns=40,
        turn_timeout_s=90.0,
        go=False,
    )
    assert cmd[cmd.index("--max-turns") + 1] == "40"
    assert cmd[cmd.index("--turn-timeout") + 1] == "90.0"


def test_task_time_limit_is_turns_times_the_time_per_turn():
    assert task_timeout(500, 120.0) == 60_000.0
    assert task_timeout(0, 0.0) == 1.0  # never zero, which would end a task at once
    assert format_duration(45) == "45 s"
    assert format_duration(120) == "2 min"
    assert format_duration(7200) == "2 h"
    assert format_duration(60_000) == "16 h 40 min"


# ------------------------------------------------------------------ translation


def test_operator_event_keeps_known_fields_and_clips_text():
    message = operator_event(
        {
            "event": "reasoning",
            "id": "t1",
            "turn": 2,
            "text": "x" * 10_000,
            "secret": "not forwarded",
        }
    )
    assert message["type"] == "harnessEvent"
    assert message["event"] == "reasoning"
    assert message["id"] == "t1" and message["turn"] == 2
    assert len(message["text"]) == harness_module.MAX_TEXT_CHARS
    assert "secret" not in message


def test_operator_event_drops_unknown_events_and_images():
    assert operator_event({"event": "log", "message": "hi"}) is None
    assert operator_event({"event": "image", "path": "/tmp/x.jpg"}) is None
    assert operator_event({"nothing": 1}) is None


def test_operator_event_summarises_a_finished_task():
    message = operator_event(
        {
            "event": "done",
            "id": "t1",
            "ok": True,
            "answer": "Done.",
            "error": "",
            "turns": 3,
            "tools_used": ["status", "drive"],
            "cost_usd": 0.0123,
            "stopped": False,
        }
    )
    assert message["ok"] is True and message["answer"] == "Done."
    assert message["tools_used"] == ["status", "drive"]
    assert message["cost_usd"] == pytest.approx(0.0123)


def test_clip():
    assert clip(None) == ""
    assert clip("abc", 5) == "abc"
    assert clip("abcdef", 4) == "abc…"


# ------------------------------------------------------- manager with a fake bridge

FAKE_BRIDGE = textwrap.dedent(
    """
    import json, sys, time
    def emit(**e):
        sys.stdout.write(json.dumps(e) + "\\n"); sys.stdout.flush()
    emit(event="ready", go=True, backend="mock", model="", runner="claude")
    running = None
    for line in sys.stdin:
        r = json.loads(line)
        if r["op"] == "run":
            running = r["id"]
            emit(event="started", id=running)
            emit(event="reasoning", id=running, turn=1, text="Looking around.")
            emit(event="tool_call", id=running, turn=1, tool="drive", args={"metres": 0.3})
            emit(event="tool_result", id=running, turn=1, tool="drive",
                 elapsed_s=0.5, is_error=False)
            emit(event="image", id=running, path="/nonexistent/look_1_head.jpg",
                 camera="head")
            if "slow" not in r["text"]:
                emit(event="done", id=running, ok=True, answer="Drove 0.3 m.", error="",
                     turns=1, tools_used=["drive"], cost_usd=None, stopped=False)
                running = None
        elif r["op"] == "stop" and running:
            emit(event="done", id=running, ok=False, answer="", error="Stopped.",
                 turns=1, tools_used=[], cost_usd=None, stopped=True)
            running = None
        elif r["op"] == "reset":
            emit(event="reset")
        elif r["op"] == "quit":
            break
    """
)


def fake_manager(tmp_path, monkeypatch, emitted, started):
    script = tmp_path / "fake_bridge.py"
    script.write_text(FAKE_BRIDGE)
    monkeypatch.setattr(
        harness_module,
        "detect_harness",
        lambda **_: HarnessAvailability(
            True, "", pathlib.Path(sys.executable), "/bin/true"
        ),
    )
    monkeypatch.setattr(
        harness_module, "bridge_command", lambda *a, **k: [sys.executable, str(script)]
    )
    return HarnessManager(
        emitted.append,
        tmp_path / "logs",
        on_task_start=lambda: started.append(True),
    )


async def wait_for(predicate, timeout=10.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("timed out")
        await asyncio.sleep(0.02)


def events(emitted, name=None):
    return [
        m
        for m in emitted
        if m["type"] == "harnessEvent" and (name is None or m["event"] == name)
    ]


def test_manager_runs_a_task_and_relays_its_events(tmp_path, monkeypatch):
    emitted, started = [], []

    async def scenario():
        manager = fake_manager(tmp_path, monkeypatch, emitted, started)
        manager.handle({"type": "getHarnessCapability"})
        assert emitted[-1]["type"] == "harnessCapability"
        assert emitted[-1]["available"] is True and emitted[-1]["state"] == "idle"

        manager.handle({"type": "harnessRun", "id": "t1", "text": "drive forward"})
        assert started == [True]
        assert manager.state == "running"
        await wait_for(lambda: events(emitted, "done"))

        assert [m["event"] for m in events(emitted)] == [
            "ready",
            "started",
            "reasoning",
            "tool_call",
            "tool_result",
            "image",
            "done",
        ]
        assert events(emitted, "tool_call")[0]["args"] == {"metres": 0.3}
        image = events(emitted, "image")[0]
        assert image["camera"] == "head" and "jpeg" not in image  # unreadable file
        assert events(emitted, "done")[0]["answer"] == "Drove 0.3 m."
        assert manager.state == "ready"
        await manager.close()

    asyncio.run(scenario())


def test_manager_stops_a_running_task(tmp_path, monkeypatch):
    emitted, started = [], []

    async def scenario():
        manager = fake_manager(tmp_path, monkeypatch, emitted, started)
        manager.handle({"type": "harnessRun", "id": "t1", "text": "slow task"})
        await wait_for(lambda: events(emitted, "tool_result"))
        manager.handle({"type": "harnessRun", "id": "t2", "text": "another"})
        assert events(emitted, "error")[-1]["message"] == "A task is already running."

        manager.handle({"type": "harnessStop"})
        await wait_for(lambda: events(emitted, "done"))
        assert events(emitted, "done")[0]["stopped"] is True
        assert manager.state == "ready"
        await manager.close()

    asyncio.run(scenario())


def test_operator_leaving_stops_the_task(tmp_path, monkeypatch):
    emitted, started = [], []

    async def scenario():
        manager = fake_manager(tmp_path, monkeypatch, emitted, started)
        manager.handle({"type": "harnessRun", "id": "t1", "text": "slow task"})
        await wait_for(lambda: events(emitted, "tool_result"))
        manager.on_operator_left()
        await wait_for(lambda: events(emitted, "done"))
        assert events(emitted, "done")[0]["stopped"] is True
        await manager.close()

    asyncio.run(scenario())


def test_stop_before_the_bridge_is_ready_drops_the_queued_task(tmp_path, monkeypatch):
    emitted, started = [], []

    async def scenario():
        manager = fake_manager(tmp_path, monkeypatch, emitted, started)
        manager.handle({"type": "harnessRun", "id": "t1", "text": "slow task"})
        manager.handle({"type": "harnessStop"})  # before the bridge has started
        done = events(emitted, "done")
        assert done and done[0]["stopped"] is True
        assert manager.state in ("starting", "ready")
        await wait_for(lambda: events(emitted, "ready"))
        await asyncio.sleep(0.2)
        assert not events(emitted, "started")
        await manager.close()

    asyncio.run(scenario())


def test_unavailable_harness_answers_a_task_with_the_reason(tmp_path, monkeypatch):
    emitted = []
    monkeypatch.setattr(
        harness_module,
        "detect_harness",
        lambda **_: HarnessAvailability(False, "stretch4_harness is not installed"),
    )

    async def scenario():
        manager = HarnessManager(emitted.append, tmp_path / "logs")
        manager.handle({"type": "harnessRun", "id": "t1", "text": "hello"})
        error = events(emitted, "error")[0]
        assert error["id"] == "t1" and "not installed" in error["message"]
        assert manager.state == "idle"

    asyncio.run(scenario())


def test_a_crashed_bridge_is_reported_and_restarted(tmp_path, monkeypatch):
    emitted, started = [], []
    crash = tmp_path / "crash.py"
    crash.write_text("import sys; sys.exit(3)\n")

    async def scenario():
        manager = fake_manager(tmp_path, monkeypatch, emitted, started)
        monkeypatch.setattr(
            harness_module,
            "bridge_command",
            lambda *a, **k: [sys.executable, str(crash)],
        )
        manager.handle({"type": "harnessRun", "id": "t1", "text": "hello"})
        await wait_for(lambda: events(emitted, "error"))
        assert "exit code 3" in events(emitted, "error")[0]["message"]
        assert manager.state == "idle"
        await manager.close()

    asyncio.run(scenario())


# ------------------------------------------------------ the real bridge and harness

FAKE_CLAUDE = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    # Stands in for `claude -p --output-format stream-json`: one tool call, then an
    # answer. Saves a `look` frame where the harness's MCP server would.
    import json, pathlib, sys, time
    args = sys.argv[1:]
    task = sys.stdin.read()
    config = json.loads(pathlib.Path(args[args.index("--mcp-config") + 1]).read_text())
    server_args = config["mcpServers"]["robot"]["args"]
    log_dir = pathlib.Path(server_args[server_args.index("--log-dir") + 1])
    (log_dir / "artifacts").mkdir(parents=True, exist_ok=True)
    (log_dir / "artifacts" / "look_1_head.jpg").write_bytes(b"not really a jpeg")
    def out(event):
        print(json.dumps(event), flush=True)
    out({"type": "system", "session_id": "s-1"})
    out({"type": "assistant", "message": {"id": "m1", "content": [
        {"type": "text", "text": "Checking status."},
        {"type": "tool_use", "id": "c1", "name": "mcp__robot__status", "input": {}}]}})
    out({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "c1", "is_error": False}]}})
    if "slow" in task:
        time.sleep(60)
    out({"type": "result", "result": "All good: " + task.strip(), "num_turns": 2,
         "total_cost_usd": 0.01, "session_id": "s-1"})
    """
)


def read_until(proc, name, timeout=60.0):
    """Bridge events up to and including the first one called name."""
    seen = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            raise AssertionError(
                f"bridge exited; saw {seen}; stderr: {proc.stderr.read()}"
            )
        event = json.loads(line)
        seen.append(event)
        if event["event"] == name:
            return seen
    raise AssertionError(f"no {name} event; saw {seen}")


@pytest.mark.skipif(
    not HAS_HARNESS,
    reason="needs the stretch4_harness module installed for this Python",
)
def test_bridge_against_the_real_harness(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    claude = bin_dir / "claude"
    claude.write_text(FAKE_CLAUDE)
    claude.chmod(0o755)
    env = dict(os.environ, PATH=f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}")
    proc = subprocess.Popen(
        [
            sys.executable,
            str(BRIDGE_SCRIPT),
            "--log-dir",
            str(tmp_path / "logs"),
            "--port",
            "18089",
            "--backend",
            "mock",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=str(tmp_path),
        env=env,
    )

    def send(request):
        proc.stdin.write(json.dumps(request) + "\n")
        proc.stdin.flush()

    try:
        ready = read_until(proc, "ready")[-1]
        assert ready["backend"] == "mock" and ready["go"] is False

        send({"op": "run", "id": "t1", "text": "say hi"})
        seen = read_until(proc, "done")
        names = [e["event"] for e in seen]
        assert names[0] == "started"
        assert "reasoning" in names and "tool_call" in names and "tool_result" in names
        assert "image" in names
        image = next(e for e in seen if e["event"] == "image")
        assert image["camera"] == "head" and image["path"].endswith("look_1_head.jpg")
        done = seen[-1]
        assert done["ok"] is True and done["answer"] == "All good: say hi"
        assert done["tools_used"] == ["status"]

        send({"op": "run", "id": "t2", "text": "slow task"})
        read_until(proc, "tool_result")
        started = time.monotonic()
        send({"op": "stop"})
        done = read_until(proc, "done", timeout=15)[-1]
        assert done["stopped"] is True and done["ok"] is False
        assert time.monotonic() - started < 10, "Stop must not wait for the model"

        send({"op": "reset"})
        read_until(proc, "reset")
    finally:
        send({"op": "quit"})
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


@pytest.mark.skipif(
    not HAS_HARNESS,
    reason="needs the stretch4_harness module installed for this Python",
)
def test_bridge_ends_a_task_past_its_time_limit(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    claude = bin_dir / "claude"
    claude.write_text(FAKE_CLAUDE)
    claude.chmod(0o755)
    env = dict(os.environ, PATH=f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}")
    proc = subprocess.Popen(
        [
            sys.executable,
            str(BRIDGE_SCRIPT),
            "--log-dir",
            str(tmp_path / "logs"),
            "--port",
            "18090",
            "--backend",
            "mock",
            "--max-turns",
            "2",
            "--turn-timeout",
            "1",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=str(tmp_path),
        env=env,
    )

    def send(request):
        proc.stdin.write(json.dumps(request) + "\n")
        proc.stdin.flush()

    try:
        read_until(proc, "ready")
        started = time.monotonic()
        send({"op": "run", "id": "t1", "text": "slow task"})
        done = read_until(proc, "done", timeout=20)[-1]
        assert time.monotonic() - started < 15, "the 2 s limit must end the task"
        assert done["ok"] is False and done["stopped"] is False
        assert "time limit" in done["error"] and "2 turns" in done["error"]

        # The next task runs normally.
        send({"op": "run", "id": "t2", "text": "say hi"})
        done = read_until(proc, "done")[-1]
        assert done["ok"] is True and done["error"] == ""
    finally:
        send({"op": "quit"})
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
