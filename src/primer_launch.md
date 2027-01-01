# Launching the Interface

A launch brings up two things in order: the `ROS2` stack, which includes `web_teleop_server` (the robot side of teleop; see [`primer_robot.md`](primer_robot.md)), and a local HTTPS server that serves the interface and forwards operators' websockets to it. Two entry points start that sequence — a person at a terminal, and the onboard Firebase daemon acting on a request from a dashboard. Both run the same code to do it.

What differs between them is the **hosting mode**: which host serves the operator interface.

## Hosting modes

The robot's own `express` server runs in every mode. The hosting mode decides where an operator *fetches* the interface from, and with it how the operator reaches `web_teleop_server`.

| Mode | Doors open | Bundles built | How operators reach `web_teleop_server` |
| --- | --- | --- | --- |
| `local` | LAN only | `dist/` | `wss://<host>/teleop`, same origin as the page |
| `firebase` | LAN **and** cloud | `dist/` and `dist-firebase/` | LAN as above; cloud operators claim the seat in Firebase and get a WebRTC offer there |

There is no `dual`. `--firebase` *adds* the cloud door rather than replacing the LAN one, so the configuration that used to be called dual is simply what `firebase` means now — and the operator picks a door by URL, not by launch flag.

The LAN bundle is built in both modes, because the LAN door is what keeps working when the cloud does not. In `firebase` mode `web_teleop_server` serves both doors at once and lets whichever operator arrives first hold the session; the other is refused as `occupied`. A LAN session also holds the Firebase operator seat, so the dashboard shows the robot as in use.

## Operator URLs

One meaning per URL, in every mode. This is the point of the split: it used to be possible to believe you were testing the cloud while driving over the LAN.

| URL | Serves | Finds the robot by | Modes |
| --- | --- | --- | --- |
| `https://<host>/local/operator/` | LAN bundle (`dist/`) | its own origin, `wss://<host>/teleop`; no WAN needed | both |
| `https://<host>/operator/` | robot's local cloud bundle (`dist-firebase/`) | Firebase | `firebase`; redirects (302) to `/local/operator/` under `local` |
| `https://<project-id>.web.app/` | hosted fleet lobby; routes cards to `/r/<tag>/operator/?robot=<id>` | Firebase | `firebase` |
| `https://<project-id>.web.app/r/<tag>/operator/` | immutable release rail for `<tag>`, from Hosting | Firebase | `firebase` (live site) |
| `https://<project-id>.web.app/operator/` | unversioned fallback (and path used on preview channels) | Firebase | `firebase` |

The redirect is deliberate rather than a 404: the address bar changes, so an operator can see which door they landed in. No URL ever silently serves a different bundle. On the robot's own `express` server (`https://<host>/`), `dist-firebase/` is built from the robot's single local checkout and served off `PUBLIC_HOSTING_ORIGIN`, so `servesRails()` is `false` there and no `/r/<tag>/` prefix is used (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)).

`/teleop` exists in both modes and is the operator websocket, which `server.js` forwards to `web_teleop_server` on loopback. The robot's Firebase credentials never leave `web_teleop_server`; no page ever sees them.

The Firebase modes are optional and self-hosted: they work only if you have set up a Firebase project under your own account and deployed a dashboard into it, which is what [`onboard_firebase_robot.sh`](primer_firebase_hosting.md#step-10-onboard-the-robot) does. Nothing here is operated by Hello Robot.

## Hosting mode resolution (`HOSTING_MODE`)

Choosing hosts is only half of what a launch decides. The other half is what counts as a failure worth printing — and those are different questions.

The entire stack uses one canonical identifier, `HOSTING_MODE` (`local` or `firebase`), from `.env` and `launch_interface.sh` through `start_ros2.sh`, `web_teleop_server`, `start_web_server.sh` and `server.js`. `resolve_hosting_mode` in `scripts/lib/hosting_mode_resolution.sh` resolves `HOSTING_MODE` and records its provenance in `HOSTING_MODE_SOURCE` across four precedence layers (lowest to highest; last match wins):

1. **Default**: `local` (`HOSTING_MODE_SOURCE="default"`)
1. **`.env`**: `HOSTING_MODE=local|firebase` (`HOSTING_MODE_SOURCE=".env"`)
1. **Process environment**: `HOSTING_MODE=local|firebase` (`HOSTING_MODE_SOURCE="env:HOSTING_MODE"`)
1. **CLI flags**: `--hosting [local|firebase]`, `--local`, or `-f` / `--firebase` (`HOSTING_MODE_SOURCE="cli: ..."`)

**Local is the default**: a launch that names nothing asks for the LAN door and nothing else. Passing `--hosting` without a mode argument (or `--hosting=`) also defaults to `local`.

| `HOSTING_MODE` | Set by | Opens | Fatal when |
| --- | --- | --- | --- |
| `local` | default, `HOSTING_MODE=local`, `--local`, `--hosting [local]` | the LAN door | the installation does not validate |
| `firebase` | `HOSTING_MODE=firebase`, `-f`, `--firebase`, `--hosting firebase` | the LAN door **and** the cloud door | Firebase is unavailable |

Because CLI flags are symmetric and sit at the top of the precedence hierarchy, a standing `HOSTING_MODE=firebase` in `.env` or the environment can be overridden for a single run with `--local` (or `--hosting local`):

```bash
./launch_interface.sh --local
```

**A local launch never probes Firebase at all** — no sign-in, no `assignments/<uid>` read, no network call. A robot that was never onboarded is not merely quiet about Firebase; it is never asked.

And **nothing downgrades**. `--firebase` (or `HOSTING_MODE=firebase`) on a robot whose Firebase is broken is an error, resolved by relaunching with `--local` or without the flag. It is never silently served as local, which is what made the old `dual` mode ambiguous to troubleshoot.

| `HOSTING_MODE` | `fb_status` | Outcome |
| --- | --- | --- |
| `local` | not checked | `local`, quiet |
| `firebase` | `0` | `firebase`, quiet |
| `firebase` | `2` or `3` | error, exit 1 |

> _**NOTE:**_ Hosting mode is a different axis from Hosting *deploys*. `WEB_TELEOP_AUTODEPLOY=0` stops `branch-*` / `local-branch-*` preview-channel uploads while Firebase Hosting carries on serving the rails and preview builds it already has (and `scripts/hostingChannel.js` skips preview uploads automatically when checked out in detached `HEAD` on a release tag). A robot can be in `firebase` hosting mode with deploys switched off.

## Two ways to launch

There is **one launch path**, and both entry points take it.

**From a terminal**, `./launch_interface.sh` does the whole launch: it parses CLI flags, logs feature flags with their provenance (`feature-flags.js --all --sources`), validates the installation, resolves `HOSTING_MODE`, `WEB_TELEOP_AUTODEPLOY`, and `WEB_TELEOP_BUILD_MODE`, probes Firebase when `HOSTING_MODE=firebase`, prints the resolved launch manifest (`print_launch_manifest`, saving a copy to `$logdir/launch_manifest.txt`), runs `start_ros2.sh` and then `start_web_server.sh`, and prints the URLs an operator should visit.

Passing `--dry-run` runs every check up through `print_launch_manifest` and exits `0` without starting `ROS2` or `pm2`.

Flags are parsed before the installation is validated, so `--help` and a misspelled flag are answered without an `npm list` on a checkout that may not have one. Everything after that waits for validation to pass, because a checkout that cannot build has nothing to say about which door should open.

`stretch_web_teleop --launch` is the same launch from any directory: the command (`stretch4_web_teleop_cli/main.py`) replaces itself with `launch_interface.sh`. `colcon build` installs it with `pip install -e .`.

**From your dashboard**, `stretch_firebase_daemon.js` receives a command over the Realtime Database and spawns **the same script with the same flag**: `./launch_interface.sh -f`, with `WEB_TELEOP_LOG_DIR` in the child environment so the run lands in a directory the daemon is already tailing. On daemon startup (`initDaemon`) and before each dashboard launch (`handleLaunchCommand`), the daemon also runs `git describe --tags --always --dirty --match "v*"` (`scripts/releaseTag.js`) and writes `robots/<fleetId>/build` (`{ describe, rail? }`) and `robots/<fleetId>/branch` so the hosted lobby routes the robot's card to `/r/<tag>/operator/` (see [`primer_firebase_hosting.md`](primer_firebase_hosting.md)). The daemon does not watch `.git/` while idle in `standby`, so switching tags on an idle robot requires `./firebase_console_config.sh --refresh` to update its card immediately.

That means the daemon re-runs a Firebase probe its claim has already proved. The database rules gate `robots/$fleetId` on exactly the predicate `checkFirebaseRobotAccess.js` asserts — `assignments/<uid>/role === 'robot'`, `name === $fleetId`, `robots/$fleetId/uid === auth.uid` — so a daemon that received a claim and is reporting status has satisfied it. The probe costs one redundant sign-in, typically a second or two.

That redundancy is the price of there being one path. A second path to avoid one gate means every future divergence compounds; if probe flakiness ever proves real, the fix is a retry inside `check_firebase_readiness`, which helps both callers.

Two scripts were deleted on the way here. `launch_interface_firebase.sh` parsed `-m` and resolved `teleop_log_dir`, both of which were already done downstream, and the daemon judged success by exit code alone. `launch_teleop_stack.sh` was the shared spine for as long as a second front door called it; once the daemon came through the front door, a spine with one caller was indirection for its own sake, so `start_ros2.sh` and `start_web_server.sh` are invoked from `launch_interface.sh` directly.

## All launch paths

Every path through a launch, the script that owns each step, the argument that chooses between them, and what each of the signaling preflight's exit codes produces, is drawn in [`launch_paths.md`](../.gitbook/assets/launch_paths.md).

It is mermaid in a fenced block, so it renders inline and is edited as text. There is no generated image beside it to keep in step.

## After the mode is locked

Once `HOSTING_MODE` is resolved and preflights pass, `launch_interface.sh` writes `$logdir/launch_manifest.txt`, exports `FEATURE_VOICE_CONTROL_INTERFACE` and `HOSTING_MODE`, and runs `start_ros2.sh` (which exports every feature flag and starts `web_teleop_server` with the rest of ROS), then `start_web_server.sh --hosting "$HOSTING_MODE"`. ROS comes up exactly one way regardless of who asked, because there is only one way.

`echo_failure_help` lives in `scripts/lib/teleop_config.sh` and is called when the installation does not validate and when either of those two scripts fails. Since the daemon spawns `launch_interface.sh` itself, a dashboard launch packages the same `stretch4_web_teleop_logs.zip` as a hand-run one, and the non-zero exit reaches `stretch_firebase_daemon.js` either way.

Validation runs before anything is torn down, which matters: `start_ros2.sh` calls `stop_interface.sh`, so a robot with missing certificates would otherwise lose a working stack to a launch that cannot finish.

`start_ros2.sh` is a gate, not merely a step. It tears down any previous stack through `stop_interface.sh`, verifies `rmw_zenohd` actually started, and scans the launch log for errors. Any of those failing stops the launch before bundles are built, so a dead `ROS2` stack can never be reported as a successful launch.

`start_web_server.sh` builds the bundles the mode calls for through `build_and_wait_bundles`, waits for them with `waitForBundles.js`, then starts `server.js` under `pm2` with `--update-env`. Nothing is written back to the front door: `HOSTING_MODE` cannot change after it is locked, so there is no `<logdir>/hosting_mode` file and no read-back.

`build_and_wait_bundles` exports `HOSTING_MODE` (`local` or `firebase`) directly, and every `pm2 start` call passes `--update-env` so an existing PM2 daemon refreshes its environment on each launch. `server.js` reads `process.env.HOSTING_MODE || "local"` directly to decide what `/` serves. `web_teleop_server` reads the same value from the ROS launch's environment to decide whether to join the Firebase room and hold the seat for LAN operators.

Because the localstorage bundle is always built with publicPath `/local/`, `dist/` is identical whichever mode produced it and never needs rebuilding because the mode changed. `clear_bundles` remains, for a different reason: a bundle left by an earlier run would satisfy `waitForBundles.js` on sight and pass a build that never ran.

A failed build calls `stop_cloud_mode`, which stays private to this script: it deletes the `pm2` processes it started, the autodeploy watcher included, and clears the bundles. Then it exits 1 in either mode. Neither degrades into the other.

`start_hosting_autodeploy` starts after the bundles exist rather than before, so the watcher never surveys a directory `clear_bundles` has just emptied.

## When a host is unavailable

Four checks run before the stack starts, and they fail differently on purpose.

**`validate_installation`** checks `.env`, `node_modules`, `npm list --depth=0` and the SSL certificates. It gates every launch in every mode, because the certificates are not a per-transport concern: `server.js` reads them with `fs.readFileSync` at module scope, unguarded, so a missing certificate means the robot's HTTPS server never starts — and that server is the only way operators reach `web_teleop_server`, at `wss://<host>/teleop`. A robot with broken certificates therefore has no teleop in any hosting mode, Firebase included. There is no `check_local_readiness` and no `local_status`: local hosting has no precondition of its own.

It also runs before the Firebase probe on purpose. `checkFirebaseRobotAccess.js` reports a missing `node_modules` as its own "set up and broken" code, so probing first would blame Firebase for a broken installation.

The **Firebase readiness check** (`check_firebase_readiness`) runs the other three in order and sets `fb_status`. Only the first of them decides that value.

The **signaling preflight** (`scripts/checkFirebaseRobotAccess.js`) signs in with the robot account and reads `assignments/<uid>` — exactly what `web_teleop_server` does moments later. It is the only check that can veto a cloud host, and `fb_status` is its exit code, which separates a robot that was never set up from one that was set up and has stopped working:

| Exit | Meaning |
| --- | --- |
| `0` | Firebase signaling can work on this robot right now. |
| `2` | No Firebase credentials in `.env`; nobody has ever set this robot up for Firebase. |
| `3` | Credentials are present and something is wrong — the install, the account, the binding, or the network. |

Any other non-zero code is node failing to run the probe, and counts as `3`. Both are fatal to `HOSTING_MODE=firebase`; they differ only in what the error advises. The header of [`checkFirebaseRobotAccess.js`](../scripts/checkFirebaseRobotAccess.js) lists what produces each code.

Since `local` is the default, this probe runs only when `HOSTING_MODE=firebase` (via `-f`, `--firebase`, `--hosting firebase`, `.env`, or the environment) asked for the cloud door. A bare `./launch_interface.sh` never executes it.

It parses `.env` itself instead of through `dotenv`, and requires the Firebase packages only after the credential check passes, so a robot that never touched Firebase exits `2` at once rather than dying on a missing module.

The **hosting preflight** (`check_firebase_host_setup`) checks the Firebase CLI credential, which is separate from the robot account and only uploads builds. It runs only once the signaling preflight has passed. Failing it sets `WEB_TELEOP_AUTODEPLOY=0` (with `WEB_TELEOP_AUTODEPLOY_SOURCE="preflight (no Firebase CLI credential)"`) and the launch proceeds — it never touches `fb_status`, so a robot can be in `firebase` hosting mode with preview uploads switched off.

The **daemon check** warns when `stretch-web-teleop-daemon.service` is down, because your dashboard cannot start or stop a robot without it. It never vetoes.

Those last two print whatever they have to say straight to the terminal. The probe's own reason is captured into `firebase_error` instead, so the caller can frame it: `2` and `3` are both fatal but want different advice.

`HOSTING_MODE=firebase` exits non-zero on any failure, because the cloud door was asked for by name and is not quietly substituted — and a non-zero exit is how the daemon learns to report the launch as failed rather than claiming success over a robot your dashboard cannot reach.

The same rule applies later, if the build itself fails rather than the preflight.

## Reference: script arguments

| Script | Flag | Argument | Meaning |
| --- | --- | --- | --- |
| `stretch_web_teleop` | `--launch` | — | Run `launch_interface.sh`, forwarding every option not listed here. |
| | `--stop`, `--kill` | — | Run `stop_interface.sh`. Takes no other options. |
| | `-m`, `--map` | path to `.yaml` | Passed to `launch_interface.sh` as `-m`, with a relative path resolved against the current directory. |
| | `-h`, `--help` | — | Show usage. After `--launch`, show that of `launch_interface.sh`. |
| `launch_interface.sh` | `--hosting` | `[local\|firebase]` | Set `HOSTING_MODE` explicitly. Defaults to `local` when omitted or passed without a value. |
| | `-f`, `--firebase` | — | Shorthand for `--hosting firebase`. Opens the cloud door in addition to the LAN door. |
| | `--local` | — | Shorthand for `--hosting local`. Overrides a standing `HOSTING_MODE=firebase` in `.env` or the environment. |
| | `-m` | path to `.yaml` | Map to load, passed to `start_ros2.sh`. Ignored if the file does not exist (continues in map-less mode). |
| | `--dry-run` | — | Validate installation, resolve configuration and provenance, run preflights, print the manifest, and exit 0 without touching ROS2 or PM2. |
| | `--overwrite-volume` | `[0.0-1.0]` | Overwrite system audio volume (defaults to `0.8` when passed without a value). |
| | `-h`, `--help` | — | Show usage. |
| `start_ros2.sh` | `-l` | directory | Log directory. Ignored if not an existing directory. |
| | `-m` | path to `.yaml` | Map; becomes `map_yaml:=` on the ROS launch if the file exists. |
| `start_web_server.sh` | `--hosting` | `[local\|firebase]` | Hosting mode, and so which bundles to build. Defaults to `local`. |
| | `-f`, `--firebase` | — | Shorthand for `--hosting firebase`. |
| | `--local` | — | Shorthand for `--hosting local`. |
| | `-l` | directory | Log directory (existing directory only), also exported as `REDIRECT_LOGDIR` for `pm2` children. |
| | `-o` | file path | Log file, so parent and child write to the same one. |
| | `-h`, `--help` | — | Show usage. |
| `stop_interface.sh` | — | — | No arguments. |
| `firebase_console_config.sh` | `--install` | — | Create and start the daemon service. |
| | `--refresh` | — | Clear PM2 processes and restart the daemon; resets status to `standby` and republishes `robots/<fleetId>/build`. |
| | `--deploy` | — | Run `npm run deploy:hosting` (`scripts/deployHosting.js`): publishes a live rail from a clean `v*` tag in `release.json`, or a `rails-<slug>` preview channel when not on a clean release tag. |
| `onboard_firebase_robot.sh` | `--email` | address | Operator to assign this robot to. Prompted for when omitted. |
| | `--non-interactive` | — | Never prompt. Needs `--email` and a logged-in Firebase CLI. |
| | `--skip-daemon` | — | Do the Firebase work only, installing no service. |
| | `-h`, `--help` | — | Show usage. |

## Reference: environment variables

| Variable | Values | Meaning |
| --- | --- | --- |
| `HOSTING_MODE` | `local` or `firebase` | Canonical hosting mode across `.env`, the process environment, `launch_interface.sh`, `start_ros2.sh`, `web_teleop_server`, `start_web_server.sh` and `server.js`. Any other value is an error, `dual` included. Defaults to `local`. |
| `WEB_TELEOP_BUILD_MODE` | `development` or `production` | Watch-and-rebuild (`development`, default), or a one-shot production build (`production`). Process environment overrides `.env`. |
| `WEB_TELEOP_LOG_DIR` | directory | Log directory. The daemon sets it so it can tail the whole run. |
| `WEB_TELEOP_AUTODEPLOY` | `0` or `1` | Controls Firebase Hosting `branch-*` / `local-branch-*` preview-channel uploads when checked out on a branch (detached-`HEAD` release tags skip autodeploy via `scripts/hostingChannel.js`). Respects the process environment and `.env` before defaulting to `1`; cleared to `0` when the Firebase CLI has no usable credential. Does not change `HOSTING_MODE` or `fb_status`. |
| `WEB_TELEOP_FIREBASE_PROBE_TIMEOUT_MS` | milliseconds, default `15000` | Deadline on the signaling preflight. |
| `WEB_TELEOP_LEASE_TIMEOUT_MS` | milliseconds, default `8000` | Deadline on each Realtime Database request `web_teleop_server` makes (seat claims and releases, the room). |
| `WEB_TELEOP_BUILD_TIMEOUT_MS` | milliseconds, default `120000` | How long `waitForBundles.js` waits for bundles. |
| `FIREBASE_TOKEN` | CI token | Lets the hosting preflight pass with no interactive CLI login. |

`HOSTING_MODE` precedence runs lowest to highest; the last one that applies wins: Default (`local`), then `.env` (`HOSTING_MODE`), then process environment (`HOSTING_MODE`), then CLI (`--hosting`, `--local`, `-f`/`--firebase`).
Every launch script rejects an unknown flag and takes `-h`/`--help`.

## Shared libraries

These are sourced rather than executed, because the environment they set has to land in the calling shell.

| Library | Provides | Sourced by |
| --- | --- | --- |
| `scripts/lib/teleop_env.sh` | `teleop_setup_env`: `PATH`, `hello-robot.conf`, fleet identity (`HELLO_FLEET_ID` and `HELLO_FLEET_ID_SOURCE`), middleware, workspace overlay | `launch_interface.sh`, `start_ros2.sh`, `scripts/validate_installation.sh` |
| `scripts/lib/teleop_config.sh` | `teleop_env_val` (unified `.env` reader), `teleop_resolve_build_mode`, `teleop_resolve_autodeploy`, `teleop_log_dir` and the `latest_run` symlink, `print_launch_manifest`, `validate_installation`, `echo_failure_help` | `scripts/validate_installation.sh`, and `launch_interface.sh` by way of `hosting_mode_resolution.sh` |
| `scripts/lib/hosting_mode_resolution.sh` | `resolve_hosting_mode`, the `STATUS_*` codes, `check_firebase_readiness`, `check_firebase_host_setup`, and `firebase_warn_if_daemon_down` | `launch_interface.sh` |

`scripts/validate_installation.sh` is not a library but a thin wrapper around `validate_installation`, so the check can be run without starting a launch. Nothing in the launch path depends on it — `launch_interface.sh` calls the function directly — but it is the thing to run by hand when a launch is refused, and worth asking for in a support thread:

```bash
./scripts/validate_installation.sh; echo $?
```
