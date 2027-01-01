"""Configuration for `web_teleop_server`, from the environment and the checkout's files.

The launch scripts export everything here (see start_ros2.sh), so a launch from a
terminal and one from the Firebase daemon configure the server the same way. Run on
its own, it falls back to the checkout's .env and features.json, like server.js.
"""

import json
import os
import socket
from dataclasses import dataclass, field
from pathlib import Path

TRUTHY = {"1", "true", "yes", "on"}
FALSY = {"0", "false", "no", "off"}

DEFAULT_REPO_DIR = Path.home() / "ament_ws" / "src" / "stretch4_web_teleop"
DEFAULT_HARNESS_DIR = Path.home() / "repos" / "stretch4_harness"

FIREBASE_KEYS = (
    "PUBLIC_FIREBASE_API_KEY",
    "PUBLIC_FIREBASE_AUTH_DOMAIN",
    "PUBLIC_FIREBASE_DATABASE_URL",
    "PUBLIC_FIREBASE_PROJECT_ID",
)


def read_env_file(path: Path) -> dict[str, str]:
    """Parse a dotenv file: KEY=value lines, # comments, optional quotes.

    Args:
        path: The .env file. A missing file reads as empty.

    Returns:
        The variables it sets.
    """
    values: dict[str, str] = {}
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return values
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip().removeprefix("export ").strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key] = value
    return values


def load_features(repo_dir: Path, environ: dict[str, str]) -> dict[str, bool]:
    """Feature flags as feature-flags.js resolves them: features.json, then FEATURE_<NAME>.

    Args:
        repo_dir: The checkout holding features.json.
        environ: The process environment.

    Returns:
        Flag name to enabled, e.g. {"pregrasp": True, ...}.

    Raises:
        ValueError: A FEATURE_<NAME> override is not a boolean.
    """
    try:
        registry = json.loads((repo_dir / "features.json").read_text())
    except (OSError, ValueError):
        registry = {}
    features: dict[str, bool] = {}
    for name, entry in registry.items():
        raw = environ.get(f"FEATURE_{name.upper()}", "")
        value = raw.strip().lower()
        if value in TRUTHY:
            features[name] = True
        elif value in FALSY:
            features[name] = False
        elif value == "":
            features[name] = bool(entry.get("enabled", False))
        else:
            raise ValueError(f'FEATURE_{name.upper()}="{raw}" is not a boolean.')
    # Flags the server reads even when features.json is unavailable.
    for name in (
        "voice_control_interface",
        "voice_input_recording",
        "local_collision_avoidance",
        "ee_velocity_limiter",
        "aruco_localization",
        "pregrasp",
    ):
        features.setdefault(name, environ.get(f"FEATURE_{name.upper()}", "0") in TRUTHY)
    return features


@dataclass
class ServerConfig:
    """Everything `web_teleop_server` needs to know about where it runs."""

    repo_dir: Path
    fleet_id: str
    hosting_mode: str
    """local: LAN operators only. firebase: also cloud operators, rendezvousing through
    the Realtime Database."""
    ws_host: str
    ws_port: int
    """Where the LAN operators' websocket server listens. server.js forwards
    wss://<host>/teleop here, so it only needs to be reachable from this computer."""
    local_server_url: str
    """This robot's express server, for minting voice credentials over loopback."""
    video_params_file: Path
    video_fps: float
    video_max_dim: int
    gripper_video_fps: float
    audio_device: str
    """ALSA device for the robot microphone. Empty disables robot audio."""
    ice_servers: list[str]
    features: dict[str, bool]
    firebase: dict[str, str] = field(default_factory=dict)
    robot_username: str = ""
    robot_password: str = ""
    use_compliant_gripper_calibration: bool = True
    video_niceness: int = 0
    """Niceness of the camera threads; 0 keeps normal priority. Above 0, video yields
    the CPU to the rest of the robot when it is busy, at the cost of latency."""
    harness_dir: Path = DEFAULT_HARNESS_DIR
    """Checkout of stretch4_harness. The interface offers its AI view only when this
    holds the harness and its .venv."""
    harness_go: bool = True
    """Let the harness move the robot. Off, its model can only look and read status."""
    harness_backend: str = "live"
    """live: the real robot through stretch_body_server. mock: an in-memory robot."""
    harness_model: str = ""
    """Model passed to the harness runner; empty uses the runner's default."""
    harness_max_turns: int = 15
    harness_port: int = 8089
    """Loopback port of the harness gateway the bridge starts."""

    @property
    def firebase_enabled(self) -> bool:
        return self.hosting_mode == "firebase"

    def describe(self) -> str:
        """One line per setting, without secrets, for the launch log."""
        return "\n".join(
            [
                f"fleet_id={self.fleet_id}",
                f"hosting_mode={self.hosting_mode}",
                f"listen=ws://{self.ws_host}:{self.ws_port}/teleop",
                f"video={self.video_fps}fps max {self.video_max_dim}px, "
                f"gripper {self.gripper_video_fps}fps, niceness {self.video_niceness}",
                f"audio_device={self.audio_device or '<none>'}",
                "features="
                + ",".join(f"{k}:{int(v)}" for k, v in sorted(self.features.items())),
            ]
        )


def load_config(environ: dict[str, str] | None = None) -> ServerConfig:
    """Build the server configuration.

    Args:
        environ: The environment to read; defaults to os.environ.

    Returns:
        The configuration.

    Raises:
        ValueError: A setting has a value it cannot take.
    """
    env = dict(os.environ if environ is None else environ)
    repo_dir = Path(env.get("WEB_TELEOP_REPO_DIR") or DEFAULT_REPO_DIR).expanduser()
    dotenv = read_env_file(repo_dir / ".env")

    def setting(name: str, default: str = "") -> str:
        """The process environment wins over .env, as in teleop_env_val."""
        value = env.get(name)
        if value is None or value == "":
            value = dotenv.get(name, default)
        return value

    hosting_mode = setting("HOSTING_MODE", "local") or "local"
    if hosting_mode not in ("local", "firebase"):
        raise ValueError(
            f"HOSTING_MODE must be local or firebase, not {hosting_mode!r}."
        )

    fleet_id = setting("HELLO_FLEET_ID") or socket.gethostname()
    params_file = setting("WEB_TELEOP_VIDEO_PARAMS")
    if not params_file:
        params_file = str(repo_dir / "config" / "configure_video_streams_params.yaml")
        try:
            from ament_index_python.packages import get_package_share_directory

            installed = (
                Path(get_package_share_directory("stretch4_web_teleop"))
                / "config"
                / "configure_video_streams_params.yaml"
            )
            if installed.exists():
                params_file = str(installed)
        except Exception:
            pass

    ice_servers = [
        url.strip()
        for url in setting(
            "WEB_TELEOP_ICE_SERVERS", "stun:stun1.l.google.com:19302"
        ).split(",")
        if url.strip()
    ]

    return ServerConfig(
        repo_dir=repo_dir,
        fleet_id=fleet_id,
        hosting_mode=hosting_mode,
        ws_host=setting("WEB_TELEOP_WS_HOST", "127.0.0.1"),
        ws_port=int(setting("WEB_TELEOP_WS_PORT", "8765")),
        local_server_url=setting("WEB_TELEOP_LOCAL_SERVER", "https://localhost").rstrip(
            "/"
        ),
        video_params_file=Path(params_file),
        video_fps=float(setting("WEB_TELEOP_VIDEO_FPS", "15")),
        video_max_dim=int(setting("WEB_TELEOP_VIDEO_MAX_DIM", "1280")),
        gripper_video_fps=float(setting("WEB_TELEOP_GRIPPER_VIDEO_FPS", "15")),
        video_niceness=int(setting("WEB_TELEOP_VIDEO_NICENESS", "0")),
        audio_device=setting("WEB_TELEOP_AUDIO_DEVICE", "default"),
        ice_servers=ice_servers,
        features=load_features(repo_dir, env),
        firebase={key: setting(key) for key in FIREBASE_KEYS},
        robot_username=setting("ROBOT_USERNAME"),
        robot_password=setting("ROBOT_PASSWORD"),
        use_compliant_gripper_calibration=setting(
            "WEB_TELEOP_USE_COMPLIANT_GRIPPER_CALIBRATION", "1"
        ).lower()
        in TRUTHY,
        harness_dir=Path(
            setting("STRETCH4_HARNESS_DIR") or DEFAULT_HARNESS_DIR
        ).expanduser(),
        harness_go=setting("WEB_TELEOP_HARNESS_GO", "1").lower() in TRUTHY,
        harness_backend=_harness_backend(setting("WEB_TELEOP_HARNESS_BACKEND", "live")),
        harness_model=setting("WEB_TELEOP_HARNESS_MODEL"),
        harness_max_turns=int(setting("WEB_TELEOP_HARNESS_MAX_TURNS", "15")),
        harness_port=int(setting("WEB_TELEOP_HARNESS_PORT", "8089")),
    )


def _harness_backend(value: str) -> str:
    """Validate WEB_TELEOP_HARNESS_BACKEND.

    Raises:
        ValueError: It is neither live nor mock.
    """
    value = (value or "live").strip().lower()
    if value not in ("live", "mock"):
        raise ValueError(f"WEB_TELEOP_HARNESS_BACKEND must be live or mock, not {value!r}.")
    return value
