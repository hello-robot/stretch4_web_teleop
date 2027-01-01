"""
The stretch_web_teleop command: launch or stop web teleop from any directory.

A thin front for launch_interface.sh and stop_interface.sh. Options it does not
know are handed to launch_interface.sh untouched, so that script stays the one
place launch options are defined and validated.

This lives in its own package, which ament does not install, so that a sourced
workspace cannot shadow it with a copy that is not next to the scripts.
"""

import argparse
import os
import sys
from pathlib import Path
from typing import List, Optional

REPO_DIR = Path(__file__).resolve().parents[1]
LAUNCH_SCRIPT = "launch_interface.sh"
STOP_SCRIPT = "stop_interface.sh"


def build_command(argv: List[str]) -> List[str]:
    """
    Translate command line arguments into the script invocation they ask for.

    Exits through argparse on --help or a usage error.

    Args:
        argv: Arguments, without the program name.

    Returns:
        The absolute path of the script to run, followed by its arguments.
    """
    parser = argparse.ArgumentParser(
        prog="stretch_web_teleop",
        usage="%(prog)s (--launch [--map MAP] [launch options] | --stop)",
        description="Launch or stop web teleop on this robot.",
        epilog=f"Any other option is passed to {LAUNCH_SCRIPT}, such as "
        "--firebase, --local, --hosting, --dry-run and --overwrite-volume. "
        "Run 'stretch_web_teleop --launch --help' to list them.",
        allow_abbrev=False,
        add_help=False,
    )
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--launch", action="store_true", help="launch web teleop")
    action.add_argument(
        "--stop", "--kill", action="store_true", help="stop a running web teleop"
    )
    parser.add_argument("-m", "--map", help="map .yaml to load, with --launch")
    parser.add_argument("-h", "--help", action="store_true", help="show this message")

    # --help on its own is ours; after --launch it is the script's.
    if "--launch" not in argv and ("-h" in argv or "--help" in argv):
        parser.print_help()
        parser.exit()

    args, launch_options = parser.parse_known_args(argv)

    if args.stop:
        if args.map is not None or launch_options:
            parser.error("--stop takes no other options")
        return [str(REPO_DIR / STOP_SCRIPT)]

    command = [str(REPO_DIR / LAUNCH_SCRIPT), *launch_options]
    if args.help:
        command.append("--help")
    if args.map is not None:
        # The script changes directory before it uses the map, so a path
        # relative to the caller has to be resolved here.
        command += ["-m", os.path.abspath(os.path.expanduser(args.map))]
    return command


def main() -> None:
    """Replace this process with the script, so signals and exit status are its own."""
    command = build_command(sys.argv[1:])
    if not os.path.isfile(command[0]):
        sys.exit(
            f"ERROR: {command[0]} not found. Install this command from a checkout "
            "of stretch4_web_teleop with 'pip install -e .'"
        )
    os.execv(command[0], command)


if __name__ == "__main__":
    main()
