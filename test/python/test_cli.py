"""Tests for the stretch_web_teleop command's argument handling."""

import os
import sys
from pathlib import Path

import pytest

REPO_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_DIR))

from stretch4_web_teleop_cli.main import build_command  # noqa: E402

LAUNCH = str(REPO_DIR / "launch_interface.sh")
STOP = str(REPO_DIR / "stop_interface.sh")


def test_launch():
    assert build_command(["--launch"]) == [LAUNCH]


@pytest.mark.parametrize("flag", ["--stop", "--kill"])
def test_stop(flag):
    assert build_command([flag]) == [STOP]


@pytest.mark.parametrize("flag", ["--map", "-m"])
def test_relative_map_is_resolved_against_the_caller(flag, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    expected = os.path.join(os.getcwd(), "maps", "home.yaml")
    assert build_command(["--launch", flag, "maps/home.yaml"]) == [
        LAUNCH,
        "-m",
        expected,
    ]


def test_launch_options_are_forwarded_in_order():
    options = ["--hosting", "firebase", "--overwrite-volume", "0.5", "--dry-run", "-f"]
    assert build_command([*options, "--launch"]) == [LAUNCH, *options]


def test_launch_help_is_the_scripts():
    assert build_command(["--launch", "--help"]) == [LAUNCH, "--help"]


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["--map", "a.yaml"],
        ["--launch", "--stop"],
        ["--stop", "--dry-run"],
        ["--stop", "--map", "a.yaml"],
    ],
)
def test_usage_errors(argv):
    with pytest.raises(SystemExit) as error:
        build_command(argv)
    assert error.value.code == 2
