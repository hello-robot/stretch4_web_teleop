# Primer: Firebase Setup and Multi-Rail Hosting

Firebase is an optional, self-hosted cloud backend for Stretch Web Teleop. Running your own Firebase project (the no-cost [Spark plan](https://firebase.google.com/pricing) is sufficient) adds a hosted fleet lobby, Google and Email/Password authentication, remote launch/stop controls, and WebRTC signaling over the public internet without requiring an `ngrok` or VPN tunnel. Nothing is hosted or operated by Hello Robot—your robots, users, maps, and telemetry remain inside the Firebase project you create.

This project uses three Firebase services:

| Service | What it is used for |
| --- | --- |
| **Hosting** | Serves the fleet lobby (`/`), immutable versioned operator rails (`/r/<tag>/operator/`), the unversioned fallback operator (`/operator/`), and temporary preview channels at `https://<project-id>.web.app`. |
| **Authentication** | Sign-in for human operators (Google or Email/Password) and dedicated Email/Password machine accounts for each robot. |
| **Realtime Database** | Fleet presence, robot ownership, launch/config/map requests, launch log streaming, WebRTC signaling and single-operator seat leases, and per-operator layouts, map poses, and movement recordings. |

Because the operator browser (`src/pages/operator/`) and the onboard headless robot browser (`src/pages/robot/`) exchange version-coupled WebRTC commands and telemetry (`src/shared/commands.tsx`, `src/shared/remoterobot.tsx`), a single operator bundle cannot safely drive robots checked out on different software versions. Firebase Hosting solves this by serving **multiple immutable operator rails** (`/r/<tag>/operator/`) side by side behind one shared **lobby** (`/`), routing each robot card to the rail matching the git release tag reported by that robot's onboard daemon (`robots/<fleetId>/build`).

## Contents

- **User & Administrator Guide**
  - [Set-up](#set-up)
  - [Adding a map](#adding-a-map)
  - [Managing users and robots](#managing-users-and-robots)
  - [Deploying security rules](#deploying-security-rules)
  - [Releases and rails](#releases-and-rails)
  - [Day-to-day development and operations](#day-to-day-development-and-operations)
  - [Troubleshooting](#troubleshooting)
- **Agent & Developer Architecture Reference**
  - [Directory and file map](#directory-and-file-map)
  - [How Firebase is wired into the web interface stack](#how-firebase-is-wired-into-the-web-interface-stack)
  - [Database layout, security rules, and cross-rail compatibility](#database-layout-security-rules-and-cross-rail-compatibility)
  - [Hosted URL layout and caching](#hosted-url-layout-and-caching)
  - [Release tag grammar (three-way lockstep)](#release-tag-grammar-three-way-lockstep)
  - [Webpack multi-entry and rail contract](#webpack-multi-entry-and-rail-contract)
  - [Robot build identity and lobby routing](#robot-build-identity-and-lobby-routing)
  - [Hosting channels, additive deploys, and guards](#hosting-channels-additive-deploys-and-guards)
  - [Test suites](#test-suites)

______________________________________________________________________

## Set-up

### Step 1: Check out a release tag

If you do not have a checkout of this repository yet, clone it with `git clone https://github.com/hello-robot/stretch4_web_teleop.git`.

The live site deploys from a clean checkout of a `v*` release tag listed in [`release.json`](../release.json) (see [Releases and rails](#releases-and-rails)):

```bash
git fetch --tags
git checkout <tag>
```

Every *other* tag listed in `release.json` must already exist either on your live site or in local `.rails-cache/<tag>/` when Step 7 runs. On a brand-new Firebase project:

- For retained tags at `v0.2.0` or newer, build each older tag locally first with `git checkout <older-tag> && npm run deploy:hosting -- --rail-only` before checking out `<tag>`.
- If you are setting up a brand-new fork or project that does not run historical pre-rail `v0.1.0` robots (which predate `--rail-only`), edit `release.json` on your fork to list only the tags you deploy (for example `{ "rails": ["v0.2.0"] }`), commit, create an annotated `v*` tag with `git tag -a <tag> -m "Release <tag>"`, and check out `<tag>`.

### Step 2: Create a Firebase project

1. Sign in to the [Firebase console](https://console.firebase.google.com/) with a Google account and click **Create a project**.
1. Give it a name and note the generated **project ID**. Google Analytics is optional.

The account you create the project with becomes its **Owner**. You can add more owners later under **Project settings** → **Users and permissions**.

### Step 3: Add a web app

1. Open **Project settings** (gear icon) → **General** → **Your apps**, and click the web icon (`</>`).
1. Give it a nickname. **Do not** check "Also set up Firebase Hosting for this app".
1. Keep the `firebaseConfig` snippet open for Step 6.

### Step 4: Create the Realtime Database

1. Under **Build**, select **Realtime Database** → **Create Database**.
1. Choose a location, select **Start in locked mode**, and click **Enable**.
1. Copy the database URL at the top of the page, e.g. `https://YOUR_PROJECT_ID-default-rtdb.firebaseio.com`.

### Step 5: Enable Authentication

1. Under **Build**, select **Authentication** → **Get started**.
1. Enable **Email/Password**. Leave "email link" off.
1. Enable **Google**, set a public-facing name and support email, and save.
1. Leave **Anonymous** disabled.

### Step 6: Configure `.env`

If there is no `.env` in the repository root yet, create one from [`.env.example`](../.env.example), which documents every field.

Fill in the Firebase values from Steps 3 and 4, plus your Hosting origin:

```env
PUBLIC_FIREBASE_API_KEY=YOUR_API_KEY
PUBLIC_FIREBASE_AUTH_DOMAIN=YOUR_PROJECT_ID.firebaseapp.com
PUBLIC_FIREBASE_DATABASE_URL=https://YOUR_PROJECT_ID-default-rtdb.firebaseio.com
PUBLIC_FIREBASE_PROJECT_ID=YOUR_PROJECT_ID
PUBLIC_FIREBASE_STORAGE_BUCKET=YOUR_PROJECT_ID.firebasestorage.app
PUBLIC_FIREBASE_MESSAGING_SENDER_ID=YOUR_MESSAGING_SENDER_ID
PUBLIC_FIREBASE_APP_ID=YOUR_APP_ID
PUBLIC_FIREBASE_MEASUREMENT_ID=YOUR_MEASUREMENT_ID
PUBLIC_HOSTING_ORIGIN=https://YOUR_PROJECT_ID.web.app
```

These values are public and the same for every robot using your project. Each robot's `.env` will need them to connect (Step 9). `.firebaserc` is synced automatically from `PUBLIC_FIREBASE_PROJECT_ID` when you deploy or onboard a robot (or manually with `node scripts/syncFirebaseRc.js`).

### Step 7: Deploy the site

Confirm the checkout is clean (no uncommitted changes or untracked files), sign in with the Google account used to create the project, and deploy the database rules and Hosting bundle:

```bash
npm install --legacy-peer-deps
npm run firebase:login
npm run deploy:rules
npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app
```

If you are running headless, use `./node_modules/.bin/firebase login --reauth --no-localhost` instead of `npm run firebase:login`.

Your dashboard is now live at `https://YOUR_PROJECT_ID.web.app`. You can verify the published lobby and rails at any time with `./scripts/rail_status.sh`.

### Step 8: Add users

In the console, go to **Authentication** → **Users** → **Add user**, and add:

- **One account per robot.** Enter an email and password for the robot. The email does not need to be a real inbox, e.g. `<fleet-id>@example.com`. Never share one account between robots.
- **Yourself and any other operators.** Enter each person's email and a password.

> \[!NOTE\]
> Operators can skip this and sign in with Google at `https://YOUR_PROJECT_ID.web.app` instead. Their user account is added automatically the first time they sign in, but the account will not have any permissions until you assign access.

### Step 9: Configure `.env` on the robot

Get the robot's fleet ID:

```bash
cat /etc/hello-robot/hello-robot.conf | grep HELLO_FLEET_ID
```

First copy the shared `PUBLIC_*` lines from Step 6 into the robot's `.env` file. Then fill in the robot-specific account details:

```env
# The robot's account from Step 8
ROBOT_USERNAME=<fleet-id>@example.com
ROBOT_PASSWORD=your_secure_password
HELLO_FLEET_ID=stretch-se4-4001
```

`ROBOT_USERNAME` and `ROBOT_PASSWORD` are secrets. Keep them only in the robot's `.env`; never add them to the webpack allowlist in [`scripts/webpackPublicEnv.js`](../scripts/webpackPublicEnv.js) or to a URL so they stay on the robot's computer.

### Step 10: Onboard the robot

From the robot's terminal:

```bash
./onboard_firebase_robot.sh
```

When prompted:

1. Enter your email to give yourself permission to access the robot.
1. Sign in to the Firebase CLI. Open the output URL and sign in with the Google account used to create the project.
1. Enter the robot's `sudo` password to install the background service.

When finished, the robot will appear on your dashboard. You can log out of the administrator Firebase CLI session with `./node_modules/.bin/firebase logout`.

The robot's daemon reports its git build description to `robots/<fleetId>/build` (and branch name to `robots/<fleetId>/branch`) so each robot's card shows what version it is running locally.

### Step 11: Teleoperate

1. Sign in at `https://YOUR_PROJECT_ID.web.app`. The robot's card reads **Idle** once its daemon checks in, and **Offline** when it has not.
1. Set its map with **Change map**, and turn features on or off with **Edit config**. Changing config while the interface is running offers **Apply and Restart Interface**.
1. Press **Start Interface**. While it launches, the status stays **Idle** and **LOGS** streams the startup output; once the interface is up, the card turns **Ready** and opens the operator page (or waits for **Connect** if you opened **LOGS**).
1. Press **Connect** to take the operator seat and drive. **Stop Interface** tears it back down.
1. One person drives at a time. Everyone else sees the card as **In Use** and the button as **Stop Interface** (**In use by \<their email>**), and cannot take the seat until the session ends.

## Adding a map

Maps are provisioned by an administrator. `maps/<mapId>` and `assignments/<identity>/maps` are both `.write: false`, so no one can upload a map or grant themselves access from the dashboard. A map's ID defaults to the stem of its `.yaml` filename.

### 1. Assigning a map already in Firebase

When a map already exists in Realtime Database under `maps/<mapId>`, grant access to additional operators or robots with `npm run firebase:permissions` rather than re-uploading:

1. **Grant operator access** (controls what **Change map** offers that person):

   ```bash
   npm run firebase:permissions -- --user
   ```

   Select the operator and check `<mapId>` (`(cloud)`). This sets `assignments/<identity>/maps/<mapId>: true` (`<identity>` is the user's alias if set, else their Auth uid).

1. **Grant robot download access** (authorizes the robot's daemon to fetch `maps/<mapId>` if `<mapId>.yaml` is not already in `~/stretch_user/maps/`):

   ```bash
   npm run firebase:permissions -- --robot
   ```

   Select the robot, choose **Edit assigned users, cloud maps, and feature flags**, and check `<mapId>`. This sets `assignments/<fleetId>/maps/<mapId>: true`.

> \[!NOTE\]
> If a map only exists locally on a robot's disk (`~/stretch_user/maps/<mapId>.yaml`) and does not need to be stored in Firebase or shared with other robots, enter `<mapId>` at the **Additional robot-local map IDs** prompt in `npm run firebase:permissions -- --user`. The daemon loads the local file directly, so no upload or `--robot` cloud-map grant is required.

### 2. Uploading a new map

To upload a new ROS 2 `.yaml` map and its `.pgm` image (such as a SLAM map from `~/stretch_user/maps/<mapId>.yaml`) to Realtime Database and assign initial access in one step:

```bash
npm run firebase:upload-map -- <path/to/map.yaml>
```

Pass `--id <mapId>` to override the filename stem, or `--dry-run` to preview changes without uploading. The script reads and validates the `.pgm` referenced by `image:` in the YAML, prompts checkboxes for each operator and each robot that should have access, previews the Realtime Database diff, and writes `/maps/<mapId>`, `/assignments/<identity>/maps/<mapId>`, and `/assignments/<fleetId>/maps/<mapId>` in one atomic update.

Check every target robot in that prompt whenever the map is not already on the robot's disk: a robot reads `maps/<mapId>` under its **fleet ID** (`assignments/<fleetId>/maps/<mapId>`), not its Auth uid, and without that grant the launch proceeds with no map.

`thumb_png_base64` on `/maps/<mapId>` is optional; set it to a small PNG of the map and the picker shows a thumbnail instead of a placeholder.

### Notes and dual map grants

- **Local files take precedence**: If a robot already has `<mapId>.yaml` on disk, that copy is used and a later edit to `maps/<mapId>` will not reach it. Give the revised map a new `--id`, or delete the stale file from `~/stretch_user/maps/` on the robot.
- **Revoking access**: Uncheck the user or robot in `npm run firebase:permissions` (or when re-running `npm run firebase:upload-map` for that map).
- **Disk access scope**: Map assignment controls what the dashboard offers and what `maps/<mapId>` entries a robot may fetch from Realtime Database, not what local files the robot can open. Anyone assigned to a robot can ask it to load any map file already on that robot's disk.
- **Why maps are assigned to both humans and robots**: `assignments/<person>/maps` controls what the dashboard's map picker offers that person, while `assignments/<fleetId>/maps` authorizes the robot's daemon to read `maps/<mapId>` when a launch asks for a map not yet on disk. Security rules see only the identity making the read request (the robot), so the second grant cannot be derived from the first. `ensureMapLocal` in [`scripts/stretch_firebase_daemon.js`](../scripts/stretch_firebase_daemon.js) still verifies that the requesting operator holds the map, after reading it.

> \[!WARNING\]
> A map assigned to a person but not to the robot still appears in their picker and the launch still proceeds, but the robot logs `Launch will continue without map` and comes up without it unless that map's `.yaml` is already in `~/stretch_user/maps/`. When you give someone a new cloud map, grant it to the robots they drive as well.

## Managing users and robots

Use the interactive permissions script from any machine logged into the Firebase CLI (`npm run firebase:login`):

```bash
npm run firebase:permissions            # choose Users or Robots interactively
npm run firebase:permissions -- --user  # jump straight to user permissions
npm run firebase:permissions -- --robot # jump straight to robot permissions
```

Pass `--dry-run` to preview the exact Realtime Database diff without writing.

- **Users (`--user`)**: Select an existing operator or choose **+ Add new user** (which looks up the email in Firebase Auth and offers to create an Email/Password account if none exists yet), optionally set or migrate an alias (`uids/<authUid>`), and check or uncheck the robots and maps that user may access.
- **Robots (`--robot`)**: Select an existing robot or choose **+ Add new robot** (binding `robots/<fleetId>/uid` and `assignments/<robotUid>`), then check or uncheck assigned operators, assigned cloud maps, and per-robot feature flag overrides (`robots/<fleetId>/config/<flag>`), or decommission the robot from Realtime Database.

You can also grant an operator access to a robot directly from that robot's terminal by re-running `./onboard_firebase_robot.sh --email <address>`; existing users keep their access.

> \[!IMPORTANT\]
> If you ever edit `uids` or `assignments` by hand instead of through `npm run firebase:permissions`, keep aliases consistent across both paths. Once `uids/<authUid>` holds an alias, the dashboard UI reads only `assignments/<alias>`, while `database.rules.json` still authorizes grants present under either `assignments/<authUid>` or `assignments/<alias>`. Adding an alias without copying `assignments/<authUid>` to `assignments/<alias>` hides every robot and map from that user's dashboard with no error, while leaving `assignments/<authUid>` behind keeps stale security-rule grants active after revoking under `assignments/<alias>`. `npm run firebase:permissions` updates and cleans up both paths atomically.

## Deploying security rules

Deploy [`database.rules.json`](../database.rules.json) separately from Hosting with:

```bash
npm run deploy:rules
```

This syncs `.firebaserc`, pulls the ruleset the project is currently enforcing, and prints a line-by-line diff against `database.rules.json`. Nothing is uploaded until you agree to the diff at the prompt. On confirmation it runs the rules test suite (`npm run test:firebase-rules`) against an ephemeral local Database Emulator and uploads `database.rules.json` when the suite passes.

A deploy replaces the entire ruleset rather than patching it, so a repository copy that has fallen behind reverts whatever it is missing. Read any removed lines in the diff carefully before confirming: they are rules the project enforces today, and the test suite gates only the paths it covers (see [Test suites](#test-suites)).

Pass `--no-check` to skip the diff and prompt for an unattended deploy (without it, a run with no interactive terminal aborts rather than assuming consent):

```bash
npm run deploy:rules -- --no-check
```

Validate rules changes in a separate staging Firebase project before running `npm run deploy:rules` against a project with active robots.

## Releases and rails

[`release.json`](../release.json) lists the `v*` release tags that remain published on the live site:

```json
{ "rails": ["v0.1.0", "v0.2.0"] }
```

Every `npm run deploy:hosting` run compiles `/r/<tag>/` for `HEAD`, carries forward the other rails listed in `release.json`, and removes any rail no longer in that list. Which release is **Latest** is queried from the GitHub repository pointed to by `git remote get-url origin` (set `GITHUB_TOKEN` in your environment if your fork is private):

| Tag being deployed | Lobby (`/`) and `/operator/` | Rails (`/r/<tag>/`) |
| --- | --- | --- |
| The GitHub release marked **Latest** | Rebuilt from this tag | `/r/<tag>/` built, the rest carried |
| Any other tag (an alpha, beta, rc, or an older release) | Left as the live site serves them (`lobby  unchanged`) | `/r/<tag>/` built, the rest carried |

The one exception is a brand-new Firebase project with no live release yet, whose first deploy builds the lobby from whichever tag is deployed.

To cut and publish a release, bump `package.json` and `package-lock.json` (plus `<version>X.Y.Z</version>` in `package.xml` when `X.Y.Z` changes) and add the new tag to `release.json` **before** tagging (the files are read from the tagged commit), confirm `git status --porcelain` is empty (untracked files count as dirty), and pass `--origin` so a dirty or non-tag checkout aborts instead of falling back to a preview channel:

```bash
npm version <tag> --no-git-tag-version
git add release.json package.json package-lock.json package.xml
git commit -m "Release <tag>" && git push
git tag -a <tag> -m "Release <tag>" && git push origin <tag>
git checkout <tag>
git status --porcelain   # must print nothing
npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app
```

To make a release the one the lobby is built from, publish its GitHub release as **Latest** first and then run `npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app` from its tag. Deploying before the GitHub release is published adds the rail and leaves the lobby alone; run the deploy again afterwards to update the lobby. A fix to the lobby itself therefore ships as a new **Latest** release.

Rails are immutable on the live site: a deploy that would overwrite an existing `/r/<tag>/` from a different commit refuses rather than replacing it. Check which rails your live site currently serves against `release.json` and `/lobby.json` at any time with:

```bash
./scripts/rail_status.sh
```

## Day-to-day development and operations

### Live development on a robot (`./launch_interface.sh -f`)

On an onboarded robot, pass `-f` / `--firebase` (or set `HOSTING_MODE=firebase` in `.env`) to run both the local and Firebase webpack watchers (see [`primer_launch.md`](primer_launch.md) for `HOSTING_MODE` precedence):

```bash
./launch_interface.sh -f
```

- The no-login local operator stays at `https://<robot_ip>/local/operator/`.
- The Firebase build is served at `https://<robot_ip>/operator/` and, when the robot is checked out on a branch, automatically published to a preview channel (`branch-<branch>` or `local-branch-<branch>`). Preview autodeploy is skipped when checked out on a detached-`HEAD` release tag, or when `WEB_TELEOP_AUTODEPLOY=0` is set in `.env`.
- Saving a file rebuilds webpack and redeploys that branch preview channel automatically.
- Both URLs connect to the same robot browser and share one operator seat, so opening one blocks the other until teleoperation ends.
- Without `-f` (or `HOSTING_MODE=firebase`), `./launch_interface.sh` defaults to `local` only. Use `--local` (or `--hosting local`) to override a standing `HOSTING_MODE=firebase` for a single local-only run.

### Testing rails and staging releases (`npm run deploy:hosting`)

Whereas `./launch_interface.sh -f` publishes a flat single-version build to `branch-<branch>`, `npm run deploy:hosting` assembles the multi-version site or a `rails-*` staging preview. The rail's name is always read from git (`HEAD`), never supplied by hand:

| Goal | Checkout state | Command | Where it publishes |
| --- | --- | --- | --- |
| **Publish a release live** | Clean `v*` tag in `release.json` | `npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app` | Live site (`YOUR_PROJECT_ID.web.app`), serving `/r/<tag>/operator/`; `/` and `/operator/` change only if `<tag>` is **Latest** |
| **Dry-run a live release** | Clean `v*` tag in `release.json` | `npm run deploy:hosting -- --dry-run --origin https://YOUR_PROJECT_ID.web.app` | Local `dist-firebase/` assembly and manifest checks only (nothing uploaded) |
| **Cache an older rail locally** | Clean `v0.2.0+` tag | `npm run deploy:hosting -- --rail-only` | Local `.rails-cache/<tag>/` only (nothing uploaded) |
| **Inspect a release before going live** | Clean `v*` tag | `npm run deploy:hosting -- --preview` | Preview channel `rails-<tag>`: the lobby and `/operator/` built from `<tag>` |
| **Test a branch or a dirty tree** | Any branch or uncommitted edits | `npm run deploy:hosting -- --preview` | Preview channel `rails-<branch>`: the lobby and `/operator/` built from `HEAD` |

Without `--origin`, running `npm run deploy:hosting` from a branch or from a working tree with modified or untracked files automatically falls back to `--preview` (`https://YOUR_PROJECT_ID--rails-<slug>-<hash>.web.app`) rather than deploying live. Preview channels carry a single build and route every card to `/operator/`, using the `rails-` prefix so manual previews never overwrite a robot's `branch-` autodeploy channel.

### Production robot runtime and maintenance

For fielded robots, set `WEB_TELEOP_BUILD_MODE=production` in `.env` so launches build one-shot production bundles rather than starting webpack watchers. [`firebase_console_config.sh`](../firebase_console_config.sh) collects common maintenance operations:

```bash
./firebase_console_config.sh --install   # create and start the background daemon service
./firebase_console_config.sh --refresh   # clear PM2 processes, restart the daemon, republish build/branch, and reset status to standby (Idle)
./firebase_console_config.sh --deploy    # delegate to npm run deploy:hosting
```

## Troubleshooting

**`this checkout is not a release: …` (or a deploy unexpectedly publishes to a `rails-*` preview channel)**
A live deploy builds `/r/<tag>/operator/` from `HEAD`, so `HEAD` must be an exact `v*` tag listed in `release.json` with an empty `git status --porcelain` (untracked files also mark the tree dirty). When `--origin` is omitted on a branch or dirty tree, `npm run deploy:hosting` falls back to `--preview` automatically; passing `--origin https://YOUR_PROJECT_ID.web.app` forces this error instead. Remove or move untracked files, check out a listed release tag, or pass `--preview` intentionally.

**`retained, not assembled here, and not on the site: <tag>`**
Every tag in `release.json` besides `HEAD` must already exist on your live site or in local `.rails-cache/<tag>/`. On a new Firebase project:

- For retained tags at `v0.2.0` or newer, check out each older tag, run `npm run deploy:hosting -- --rail-only` to build `.rails-cache/<tag>/`, then check out your target tag and run `npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app`.
- If your self-hosted fork does not run historical pre-rail `v0.1.0` robots (which predate `--rail-only`), update `release.json` on your fork to list only the tags you deploy (for example `{ "rails": ["v0.2.0"] }`), commit, create an annotated `v*` tag, and deploy from that clean tag.

**`the live lobby routes to <tag> by default, and release.json does not retain it`**
The tag being deployed is not the **Latest** release, so the live lobby stays in place, and that lobby sends robots with no release of its own to `<tag>`. Add `<tag>` back to `release.json`, or deploy the **Latest** release first so the lobby is rebuilt against it.

**The lobby did not change after a deploy.**
The deployed tag is not the GitHub release marked **Latest** on your `origin` repository. Publish it as **Latest** on GitHub and run `npm run deploy:hosting -- --origin https://YOUR_PROJECT_ID.web.app` from the tag again.

**A card warns that a release is not deployed and opens the stable interface.**
The robot is on, or has changes on top of, a tag that `release.json` does not retain, so `/r/<tag>/` is not on the site and the card opens the default rail, which may not match what the robot is running. Either add the tag to `release.json` and deploy it, or check the robot out onto a tag that is served.

**A card shows `Release <tag> is not deployed` instead of Start Interface or Connect.**
`<tag>` is the default rail, and it is not on the site, so the card has no interface to open. Add the tag back to `release.json` and redeploy it.

**A card warns that the robot has changes outside of a tag.**
The robot has commits or uncommitted changes on top of that release tag, and the card opens that tag's interface, which may not match what the robot is running. Expected on a development robot; test the branch on its preview channel, or check out a release tag.

**A card warns that the robot's checkout is not a release.**
No release tag is behind the robot's checkout, so no rail matches it and the card opens the default interface instead.

**`ERROR: robot sign-in failed` during onboarding.**
The `ROBOT_USERNAME` / `ROBOT_PASSWORD` pair in `.env` does not match a user in **Authentication** → **Users**, or `PUBLIC_FIREBASE_API_KEY` / `PUBLIC_FIREBASE_AUTH_DOMAIN` / `PUBLIC_FIREBASE_DATABASE_URL` are wrong or missing.

**`No Cloud account uses <email>` during onboarding.**
That address has no account in your project yet. Create it at `https://YOUR_PROJECT_ID.web.app` or in the console, then enter it again.

**`PERMISSION_DENIED` in the daemon logs.**
The robot's identity rows disagree. Confirm that `assignments/<robotUid>` is `{ "role": "robot", "name": "<fleetId>" }` and that `robots/<fleetId>/uid` is that same uid, then restart the daemon:

```bash
sudo systemctl restart stretch-web-teleop-daemon.service
```

**The robot never leaves `offline` in the dashboard.**
Check the daemon:

```bash
systemctl status stretch-web-teleop-daemon.service
journalctl -u stretch-web-teleop-daemon.service -n 100 --no-pager
```

**A deploy or a database command targets the wrong project.**
Check `PUBLIC_FIREBASE_PROJECT_ID` in `.env`, run `node scripts/syncFirebaseRc.js` to sync `.firebaserc`, and confirm which account the CLI is using:

```bash
./node_modules/.bin/firebase login:list
```

______________________________________________________________________

## Directory and file map

The sections below document how Firebase is wired across the repository, build contracts, security invariants, and test suites for developers and coding agents.

```text
stretch4_web_teleop/
├── release.json                        # Retained v* release tags published under /r/<tag>/
├── firebase.json                       # Hosting public dir, Cache-Control headers, predeploy gate
├── database.rules.json                 # Default-deny RTDB security and schema validation rules
├── webpack.config.js                   # Multi-entry build (--env storage, --env pages, --env rail)
├── onboard_firebase_robot.sh           # Interactive/automated robot RTDB provisioning + systemd install
├── firebase_console_config.sh          # Daemon install, PM2/daemon refresh, and deploy wrapper
├── start_robot_browser.js              # Loopback Playwright launcher injecting robot Auth credentials
├── server.js                           # Local HTTPS server + local-seat lease bridge (teleopLease.js)
├── scripts/
│   ├── stretch_firebase_daemon.js      # Systemd daemon: presence, control requests, map sync, launch logs
│   ├── checkFirebaseRobotAccess.js     # Launch-time preflight verifying robot Auth + RTDB identity binding
│   ├── teleopLease.js                  # Claims/releases rooms/<robotUid>/operator seat for LAN sessions
│   ├── firebaseAdminClient.js          # RTDB + Auth REST client reusing the Firebase CLI OAuth token
│   ├── firebasePermissions.js          # Interactive CLI (npm run firebase:permissions) for users/robots
│   ├── uploadMap.js                    # Cloud map uploader (npm run firebase:upload-map)
│   ├── syncFirebaseRc.js               # Syncs .firebaserc default project from PUBLIC_FIREBASE_PROJECT_ID
│   ├── deployHosting.js                # Assembles and publishes live rails or rails-* previews
│   ├── hostingVersion.js               # Firebase Hosting REST API additive clone + upload
│   ├── deployRules.js                  # Diffs live RTDB rules, runs emulator suite, and uploads
│   ├── requireLiveHosting.js           # firebase.json predeploy guard blocking raw CLI deploys
│   ├── releaseTag.js                   # Canonical RELEASE_TAG grammar and buildFromDescribe()
│   ├── stableRail.js                   # Resolves GitHub Latest release tag from git remote origin
│   ├── lobbyManifest.js                # Webpack plugin emitting /lobby.json on lobby-only builds
│   ├── railManifest.js                 # Webpack plugin emitting /r/<tag>/manifest.json
│   ├── hostingBundleReady.js           # Build completeness assertions (lobby, rail, whole-site)
│   ├── hostingChannel.js               # Resolves branch-* / local-branch-* preview channel ids
│   ├── firebase_hosting_autodeploy.js  # Debounced preview uploader run under PM2 on branches
│   ├── rail_status.sh                  # Probes /r/<tag>/manifest.json for every tag in release.json
│   └── webpackPublicEnv.js             # Allowlist of PUBLIC_* env vars exposed to browser bundles
├── src/
│   ├── pages/home/                     # Fleet lobby / dashboard page (src/pages/home/tsx/)
│   │   └── tsx/
│   │       ├── index.tsx               # Auth bootstrap and root render (LoginView / Dashboard)
│   │       ├── robotModel.ts           # Pure routing, warning, rail-gating, and presence logic
│   │       ├── useRail.ts              # /r/<tag>/manifest.json probe, retry, and session cache
│   │       ├── login_handler/          # FirebaseLoginHandler (Auth + RTDB subscriptions) & LocalLoginHandler
│   │       └── components/             # Dashboard, RobotCard, TeleopButton, BranchTag, sheets
│   ├── pages/operator/tsx/
│   │   └── storage_handler/            # FirebaseStorageHandler (operators/<identity>) & LocalStorageHandler
│   └── shared/signaling/
│       ├── get_signaler.ts             # Transport factory + loopback loginFirebaseSignalerAsRobot()
│       ├── TeleopSignalingCoordinator.ts # Robot-side dual transport (LocalSignaling + FirebaseSignaling)
│       ├── FirebaseSignaling.ts        # RTDB rooms/<robotUid> SDP/ICE signaling + seat heartbeats
│       ├── operatorSeat.ts             # Seat contention and heartbeat staleness predicates
│       └── signalingTransportGate.js   # First-arrival transport lock across local and Firebase doors
└── test/
    ├── admin/                          # Unit tests for firebasePermissions.js and uploadMap.js
    ├── hosting/                        # Offline + Hosting-emulator suites for rails and lobby routing
    └── security/                       # RTDB rules-deploy unit tests + Database-emulator suite
```

## How Firebase is wired into the web interface stack

### 1. Authentication and secret boundary

- **Human operators**: Sign in via Google OAuth (`signInWithPopup`) or Email/Password (`signInWithEmailAndPassword`) with `browserLocalPersistence` in [`FirebaseLoginHandler.tsx`](pages/home/tsx/login_handler/FirebaseLoginHandler.tsx). On login, `FirebaseLoginHandler` reads `uids/<authUid>` to resolve the user's optional `<alias>` (defaulting to `<authUid>`), then subscribes to `assignments/<alias || authUid>`, assigned `robots/<fleetId>` entries, `maps/<mapId>`, and `rooms/<robotUid>/operator`.
- **Robot machine credentials**: `ROBOT_USERNAME` and `ROBOT_PASSWORD` live only in the robot's `.env` and are excluded from [`scripts/webpackPublicEnv.js`](../scripts/webpackPublicEnv.js). Three local processes use them:
  1. [`scripts/stretch_firebase_daemon.js`](../scripts/stretch_firebase_daemon.js) and [`scripts/checkFirebaseRobotAccess.js`](../scripts/checkFirebaseRobotAccess.js) authenticate in Node to manage `robots/<fleetId>` and verify launch readiness.
  1. [`scripts/teleopLease.js`](../scripts/teleopLease.js) authenticates inside [`server.js`](../server.js) when `HOSTING_MODE=firebase` so LAN `socket.io` sessions still claim and release the shared `rooms/<robotUid>/operator` seat in Realtime Database.
  1. [`start_robot_browser.js`](../start_robot_browser.js) verifies that the target hostname is loopback (`localhost`, `127.0.0.1`, `::1`) and uses Playwright `context.addInitScript` to define a non-enumerable frozen `window.__STRETCH_ROBOT_FIREBASE_AUTH__` on the headless Firefox context. [`loginFirebaseSignalerAsRobot()`](shared/signaling/get_signaler.ts) reads and immediately `delete`s that property before signing in with `inMemoryPersistence`. Any hosted or manually opened `/robot/` tab lacks that injected object and fails closed.

### 2. Onboard daemon and launch control plane (`scripts/stretch_firebase_daemon.js`)

Installed as `stretch-web-teleop-daemon.service` by [`scripts/install_daemon.sh`](../scripts/install_daemon.sh) (invoked from [`onboard_firebase_robot.sh`](../onboard_firebase_robot.sh) or `./firebase_console_config.sh --install`), the daemon bridges Realtime Database and the local launch scripts:

- **Presence and build state**: Signs in as the robot, registers an `onDisconnect` handler setting `robots/<fleetId>/status` to `"offline"`, and publishes `status` (`"standby"`, `"launching"`, `"online"`, `"occupied"`), `last_updated`, `branch`, and `build` (`{ describe, rail? }`).
- **Control command dispatch**: Watches `robots/<fleetId>/control` for operator-written commands (`launch`, `stop`, `shutdown`) and clears/consumes the request as it acts on it.
- **Map materialization (`ensureMapLocal`)**: When a launch specifies `robots/<fleetId>/map_id` and `~/stretch_user/maps/<mapId>.yaml` is not already on disk, fetches `maps/<mapId>` from Realtime Database (requiring `assignments/<fleetId>/maps/<mapId>`), verifies the requesting operator also holds `<mapId>`, and writes the `.yaml` and `.pgm` locally before starting ROS2.
- **Per-robot feature overrides**: Reads `robots/<fleetId>/config/<flag>` booleans and passes them as `FEATURE_<UPPER_FLAG>=1|0` environment variables (via [`feature-flags.js`](../feature-flags.js)) when spawning [`launch_interface.sh`](../launch_interface.sh) (`./launch_interface.sh -f`) inside a managed process group ([`scripts/launchProcessGroup.js`](../scripts/launchProcessGroup.js)).
- **Launch log streaming**: Tails child output and flushes up to the last 32 KiB (`LAUNCH_LOG_MAX_CHARS`, matching the `database.rules.json` `.validate` cap) once per second to `launch_logs/<fleetId>`.

### 3. WebRTC signaling and single-operator seat lease (`src/shared/signaling/`)

[`createSignaler()`](shared/signaling/get_signaler.ts) selects the signaling backend from webpack's `process.env.storage` (`"localstorage"` vs. `"firebase"`) and peer `role`:

- **Operator browser**: Uses a single transport determined by the bundle it loaded—[`LocalSignaling`](shared/signaling/LocalSignaling.ts) (`socket.io`) on `/local/operator/`, or [`FirebaseSignaling`](shared/signaling/FirebaseSignaling.ts) (`rooms/<robotUid>` in Realtime Database) on `/operator/` and `/r/<tag>/operator/`.
- **Robot browser in `firebase` mode**: Uses [`TeleopSignalingCoordinator`](shared/signaling/TeleopSignalingCoordinator.ts), which runs `LocalSignaling` and `FirebaseSignaling` concurrently behind [`signalingTransportGate.js`](shared/signaling/signalingTransportGate.js) so a LAN operator can still connect even if WAN/Firebase is unreachable. Whichever transport starts a connection first locks the gate until `goodbye`.
- **Cross-transport seat arbitration (`rooms/<robotUid>/operator`)**:
  - Cloud operators claim `rooms/<robotUid>/operator` via RTDB transactions in `FirebaseSignaling.ts` and refresh heartbeats (`OPERATOR_SEAT_HEARTBEAT_MS` in [`operatorSeat.ts`](shared/signaling/operatorSeat.ts)), registering `onDisconnect` cleanup.
  - LAN `socket.io` operators hit [`server.js`](../server.js), which calls [`scripts/teleopLease.js`](../scripts/teleopLease.js) (`claimLocalSeat` / `releaseLocalSeat`, bounded by `WEB_TELEOP_LEASE_TIMEOUT_MS = 8000`) to write `{ active: true, transport: "local", alias: "Local", ... }` into `rooms/<robotUid>/operator`. That makes a LAN session appear as **In Use** on the cloud lobby and blocks concurrent cloud connections (and vice versa).

### 4. Operator layout and pose persistence (`FirebaseStorageHandler.tsx`)

In [`src/pages/operator/tsx/index.tsx`](pages/operator/tsx/index.tsx), `process.env.storage === "firebase"` instantiates [`FirebaseStorageHandler`](pages/operator/tsx/storage_handler/FirebaseStorageHandler.tsx) instead of [`LocalStorageHandler`](pages/operator/tsx/storage_handler/LocalStorageHandler.tsx). Both implement [`StorageHandler`](pages/operator/tsx/storage_handler/StorageHandler.tsx). `FirebaseStorageHandler` resolves `uids/<authUid>` and reads/writes `operators/<alias || authUid>` (`layouts`, `currentLayout`, `map_poses`, `map_pose_types`, `recordings`), stripping `undefined` fields before RTDB `update()` calls.

### 5. Provisioning and admin CLIs

Administrator scripts run on a workstation or during initial robot onboarding and never use `ROBOT_PASSWORD` for admin writes. [`scripts/firebaseAdminClient.js`](../scripts/firebaseAdminClient.js) reads the active Firebase CLI OAuth token (`~/.config/configstore/firebase-tools.json`) to call the Firebase Auth Identity Toolkit and Realtime Database REST APIs with administrator privileges, powering [`onboard_firebase_robot.sh`](../onboard_firebase_robot.sh), [`scripts/firebasePermissions.js`](../scripts/firebasePermissions.js), and [`scripts/uploadMap.js`](../scripts/uploadMap.js). [`scripts/syncFirebaseRc.js`](../scripts/syncFirebaseRc.js) keeps `.firebaserc` aligned with `PUBLIC_FIREBASE_PROJECT_ID` in `.env`.

## Database layout, security rules, and cross-rail compatibility

### Realtime Database schema

| Path | Written by | Purpose |
| --- | --- | --- |
| `uids/<authUid>` | administrator | Optional human alias string |
| `assignments/<identity>` | administrator | `{ robots: { <fleetId>: true }, maps: { <mapId>: true } }` for a human (`<identity>` is `<alias>` or `<authUid>`) |
| `assignments/<robotUid>` | administrator | `{ role: "robot", name: "<fleetId>" }` — machine account role binding |
| `robots/<fleetId>/uid` | administrator | Robot's Auth uid; must match `assignments/<robotUid>` above |
| `robots/<fleetId>` | robot | `status`, `last_updated`, `branch`, `build`, `name` |
| `robots/<fleetId>` | operator | `map_id`, `config/<flag>`, and one-shot `control` launch/stop requests |
| `robots/<fleetId>/power/<robotKey>` | robot's ESP32, operator | Remote sleep and wake: `power_system_status` and `power_system_requests/power_command_ack` from the robot, `power_system_requests/power_command` from the lobby. Absent until it is set up on the robot |
| `launch_logs/<fleetId>` | robot | Streamed launch output (\<= 32 KiB), readable by assigned humans |
| `maps/<mapId>` | administrator | Cloud map YAML, PGM payload, `thumb_png_base64`, `owner_uid`, `allowed_users` |
| `rooms/<robotUid>` | robot, operator | WebRTC SDP/ICE signaling and `operator` seat lease, scoped to the robot and assigned humans |
| `operators/<operatorId>` | operator | Private per-user layouts, map poses, and movement recordings (`<operatorId>` is `<alias>` if set, else `<authUid>`) |

### Security model (`database.rules.json`)

[`database.rules.json`](../database.rules.json) is default-deny at the root:

- **Identities and assignments**: Clients may read only their own `uids/<authUid>` and `assignments/<identity>`; all provisioning writes are `.write: false` (administrator REST/CLI only).
- **Fail-closed robot identity**: Robot writes to `robots/$fleetId`, `launch_logs/$fleetId`, and `rooms/$robotUid` require `assignments/<auth.uid>.role === "robot"`, `assignments/<auth.uid>.name === $fleetId`, and `robots/$fleetId/uid === auth.uid`. If you restore a database backup or migrate projects, verify both rows agree for every robot before expecting daemons or signaling rooms to come online.
- **Rooms and operator storage**: Only assigned humans and the canonical robot account can access `rooms/$robotUid`; operator claims bind `uid` to `auth.uid` (or `local:<sessionId>` when written by the robot's lease client), and `operators/$operatorId` is private to that operator's resolved identity.

### Remote sleep and wake

A robot set up for remote power (`stretch_esp32_jog`, then `f`, in `stretch4_body`) keeps its ESP32 online while its computer sleeps. The lobby finds the robot's record under `robots/<fleetId>/power`, and the power control on its card follows it ([`robotPower.ts`](pages/home/tsx/robotPower.ts)):

| Robot | Power control |
| --- | --- |
| Awake, ESP32 online | **Sleep**, then **Sleeping...**: writes a `sleep` command |
| Asleep, ESP32 online | **Wake**, then **Waking...** until the daemon reports in (`last_updated` is newer than the wake): writes a `wake` command |
| Daemon online, no remote power or ESP32 offline | **Shutdown**: writes `control` for the daemon, as before |
| Daemon offline, no remote power or ESP32 offline | **Wake**, disabled: the robot has to be turned on with its power button |

While the daemon is offline, the same record decides what the card's tag says. Each one explains itself in a tooltip:

| Tag | Meaning |
| --- | --- |
| **Server offline** | The robot is awake, but its web teleop server is not connected |
| **Robot offline** | The robot is asleep, shut down, or off the network |
| **Offline** | The daemon is offline and nothing can say whether the robot is awake: it has no remote power, or its ESP32 has lost the power board |

The command format, results, and timeouts are in `stretch_firmware_ii/arduino/hello_esp/README.md`, "Firebase".

- **A robot that doesn't acknowledge a command within 10 s is reported.** The card that sent it says so, goes back to the robot's status, and withdraws the command by setting `acknowledged` to `true`. Otherwise an ESP32 that reconnects within 60 s would still act on it. If the page is closed before then, the command isn't withdrawn.
- **The robot key is all it takes.** The `power` rules in `database.rules.json` are the ones `stretch_esp32_jog` publishes by default (`Esp32Firebase.rules()`): reading or writing `robots/<fleetId>/power/<robotKey>` needs the key, signed in or not. An ESP32 set up with a Firebase user works with them as well.
- **The robot key is a secret.** Only the robot and its assigned operators can look it up, by reading `robots/<fleetId>`. Don't log the `power` node.
- **The power record is not proof of anything else.** Anyone can write one under a key they made up, so the lobby ignores records stamped in the future, and takes whether teleop is available only from the daemon's `status`.
- **Choosing sign-in in `stretch_esp32_jog` changes the rules for every robot.** The tool then offers to publish rules that require it, which shuts out robots that have only a key. `npm run deploy:rules` puts the rules here back.

### Shared plane vs. versioned plane

All deployed `/r/<tag>/operator/` rails share **one live Lobby (`/`)** and **one live Realtime Database (`database.rules.json`)**:

- **Must remain backward-compatible across all rails in `release.json`**: `database.rules.json` predicates and RTDB schemas under `uids/<authUid>`, `assignments/<identity>`, `robots/<fleetId>` (`status`, `build`, `branch`, `map_id`, `config`, `control`), `launch_logs/<fleetId>`, `maps/<mapId>`, `rooms/<robotUid>` (SDP/ICE signaling and `scripts/teleopLease.js` seat leases), and `operators/<identity>` (`FirebaseStorageHandler` layouts/poses/recordings). Do not tighten a `.validate` rule in a way that rejects writes from an active older rail until that rail is removed from `release.json`.
- **Alias lookup asymmetry**: When `uids/<authUid>` defines an `<alias>`, `FirebaseLoginHandler.tsx` queries `assignments/<alias>` (and `operators/<identity>` + `rooms/$robotUid/operator/alias` require `<alias>`), whereas `database.rules.json` read/write predicates on `robots`, `launch_logs`, `maps`, and `rooms` accept grants under **either** `assignments/<authUid>` or `assignments/<alias>`.
- **Versioned per rail**: WebRTC data-channel commands (`src/shared/commands.tsx`, `remoterobot.tsx`, `util.tsx`) are paired per `<tag>` between `/r/<tag>/operator/` and a robot cleanly checked out on `<tag>`. Unreleased `cmd` changes must be tested via `/local/operator/`, `https://<robot-ip>/operator/`, or a preview channel (`branch-*` / `rails-*`) before tagging a new rail.

## Hosted URL layout and caching

Configured in [`firebase.json`](../firebase.json) and enforced by [`webpack.config.js`](../webpack.config.js) and [`scripts/hostingVersion.js`](../scripts/hostingVersion.js):

| Served path | Built from | `Cache-Control` | Purpose |
| --- | --- | --- | --- |
| `/` (`index.html`) | GitHub **Latest** (`npm run build:lobby`) | `no-cache` | Fleet lobby. Only `--env pages=home` emits a root `index.html`. |
| `/lobby.json` | GitHub **Latest** (`LobbyManifestPlugin`) | `no-cache` | Records `{ tag, commit, describe, stable, built }` for the live lobby. |
| `/operator/` | GitHub **Latest** (`npm run build:operator`) | `no-cache` | Unversioned fallback UI and preview-channel entrypoint. |
| `/r/<tag>/` | None | — | `404`. `railBundleReady()` rejects any rail containing `index.html` at `/r/<tag>/index.html`. |
| `/r/<tag>/manifest.json` | Clean `<tag>` checkout (`RailManifestPlugin`) | `no-cache` | Records `{ tag, commit, describe, built }`. Probed by `useRail.ts`, `deployHosting.js`, and `rail_status.sh`. |
| `/r/<tag>/operator/**` and `/r/**/bundle.js` | Clean `<tag>` checkout (`--env rail=<tag>`) | `no-cache` | Versioned operator HTML and entry chunks compiled with `publicPath: "/r/<tag>/"`. |
| `/r/<tag>/<hash>.<ext>` and `**/*.mp4` | Clean `<tag>` checkout | `public, max-age=31536000, immutable` | Content-hashed static assets cached for 1 year. |

`src/pages/robot/` is **never** built into a rail (`--env rail=<tag>` runs with `--env pages=operator`). The robot page runs exclusively inside the robot's local headless Playwright browser on loopback.

## Release tag grammar (three-way lockstep)

Every rail tag forms a URL path segment under `/r/<tag>/` and must match:

```text
^v\d+\.\d+\.\d+(-(alpha|beta|rc)\d+)?$
```

Examples: `v0.1.0`, `v0.2.0-alpha1`, `v0.2.0-beta2`, `v1.0.0-rc1` (leading `v` required; no dots inside the pre-release suffix).

This pattern is enforced in **three places that must always be modified together**:

1. [`scripts/releaseTag.js`](../scripts/releaseTag.js) (`RELEASE_TAG`) — daemon build reporting, `release.json` validation, `webpack.config.js`, and `deployHosting.js`.
1. [`database.rules.json`](../database.rules.json) (`robots/$fleetId/build/rail` `.validate` rule) — Realtime Database write validation.
1. [`src/pages/home/tsx/robotModel.ts`](pages/home/tsx/robotModel.ts) (`RAIL` and `PAST_RELEASE`) — client-side lobby routing and warning classification.

## Webpack multi-entry and rail contract

[`webpack.config.js`](../webpack.config.js) compiles `ALL_PAGES = ["robot", "operator", "home"]` from one configuration parameterized by `--env`:

| Invocation | `--env` flags | Output dir | `publicPath` | Extra manifest |
| --- | --- | --- | --- | --- |
| Local LAN bundle | `storage=localstorage` | `dist/` | `/local/` | None |
| Robot whole-site Firebase bundle | `storage=firebase` | `dist-firebase/` | `/` | None |
| Hosted lobby | `storage=firebase`, `pages=home` | `dist-firebase/` | `/` | `lobby.json` |
| Hosted fallback operator | `storage=firebase`, `pages=operator` | `dist-firebase/` | `/` | None |
| Hosted versioned rail | `storage=firebase`, `pages=operator`, `rail=<tag>` | `dist-firebase/r/<tag>/` | `/r/<tag>/` | `manifest.json` |

Key build constraints for agents editing `webpack.config.js`, `src/pages/operator/`, or `src/pages/home/`:

- **No root-absolute operator asset paths**: Operator code executes under `/local/operator/`, `/operator/`, and `/r/<tag>/operator/`. Import static assets through webpack (`file-loader` / `asset/resource`) or reference `./` relative paths; hardcoded `/operator/...` URLs break on `/local/` and `/r/<tag>/`.
- **Why `LobbyManifestPlugin` runs only on lobby-only builds**: `lobby.json` contains a `built` ISO timestamp. Whole-site dev builds (`npm run firebase`) omit `lobby.json` so [`scripts/firebase_hosting_autodeploy.js`](../scripts/firebase_hosting_autodeploy.js) can SHA-256 hash `dist-firebase/` and skip redundant preview uploads when source files have not changed.
- **Selective output cleaning**: `output.clean` is enabled only when `isProduction && (rail !== null || pages.length === ALL_PAGES.length)` so sequential partial root builds (`build:lobby` followed by `build:operator`) do not wipe each other out of `dist-firebase/`.
- **Public environment allowlist**: Only keys listed in [`scripts/webpackPublicEnv.js`](../scripts/webpackPublicEnv.js) (`PUBLIC_FIREBASE_*`, `PUBLIC_HOSTING_ORIGIN`, `PUBLIC_STABLE_RAIL`, `HELLO_FLEET_ID`) can enter browser bundles. Process environment overrides `.env` so `deployHosting.js` can inject `PUBLIC_HOSTING_ORIGIN` and `PUBLIC_STABLE_RAIL` per build. When `storage === "firebase"` and `!pages.includes("robot")`, `process.env.HELLO_FLEET_ID` is forced to `undefined` because cloud bundles resolve robots per signed-in user.

## Robot build identity and lobby routing

### How robots publish their build

In [`scripts/stretch_firebase_daemon.js`](../scripts/stretch_firebase_daemon.js), the systemd service (`stretch-web-teleop-daemon.service`) runs:

```bash
git describe --tags --always --dirty --match "v*"
```

`buildFromDescribe()` in [`scripts/releaseTag.js`](../scripts/releaseTag.js) converts that string and writes `robots/<fleetId>/build` in Realtime Database:

- **Exact clean release tag** (e.g. `v0.2.0`): writes `{ describe: "v0.2.0", rail: "v0.2.0" }`.
- **Commits ahead or dirty tree** (e.g. `v0.2.0-3-g46cf732` or `v0.2.0-dirty`): writes `{ describe: "..." }` with `rail` omitted.
- **No `v*` tag ancestor**: writes `{ describe: "<short-sha>" }` with `rail` omitted.

The daemon reads git state on startup (`initDaemon`) and when executing a `launch` command (`handleLaunchCommand`)—it does **not** watch `.git/` while idle in `standby`. Switching tags on an idle robot requires `./firebase_console_config.sh --refresh` (or launching the interface) before `robots/<fleetId>/build` updates.

### Origin gate (`servesRails`)

`servesRails()` in [`src/pages/home/tsx/robotModel.ts`](pages/home/tsx/robotModel.ts) returns `true` only when `new URL(process.env.PUBLIC_HOSTING_ORIGIN).origin === window.location.origin`.

- **Live Hosting site (`https://<project-id>.web.app`)**: `servesRails() === true`; cards probe `/r/<tag>/manifest.json` and route to `/r/<tag>/operator/?robot=<id>`.
- **Preview channels (`https://<project-id>--<channel>-<hash>.web.app`) and robot-local cloud server (`https://<robot-ip>/`)**: `servesRails() === false`; every card routes to `/operator/?robot=<id>` with no rail probing and no build mismatch warnings.

### Card resolution pipeline

On a live Hosting origin, `RobotCard.tsx` resolves each robot's route and UI state through [`robotModel.ts`](pages/home/tsx/robotModel.ts) and [`useRail.ts`](pages/home/tsx/useRail.ts):

1. **Wanted rail (`railFor`)**: Uses `robot.build.rail` if valid; otherwise extracts the nearest ancestor `v*` tag from `robot.build.describe` (`releaseBehind`, matching `PAST_RELEASE`); otherwise falls back to `PUBLIC_STABLE_RAIL` (`stableRail()`, or `null` if unset).
1. **Manifest probe (`useRailAvailable` / `probeRail`)**: Fetches `/r/<rail>/manifest.json` with `cache: "no-store"`.
   - `200 OK` -> `"deployed"` (cached in-memory for the page session; concurrent cards on the same rail share one in-flight request).
   - `404` or `410` -> `"absent"` (never cached, so a newly published rail resolves on re-render without a hard reload).
   - Network error or `5xx` -> retried once after `1000ms`; if still inconclusive -> `"unknown"`, which resolves `available = true` (fails open on transient network faults rather than falsely claiming a release is undeployed).
1. **Fallback routing (`routedRail`)**: If `wanted` is `"absent"`, falls back to `PUBLIC_STABLE_RAIL` (which is itself probed by a second `useRailAvailable(rail)` call).
1. **Warnings and refusal gates (`buildWarning`, `railNotice`, `railGate`)**:
   - Clean tag deployed -> opens `/r/<tag>/operator/?robot=<id>`, normal tag pill, no warning.
   - Commits or `-dirty` ahead of deployed `<tag>` -> opens `/r/<tag>/operator/?robot=<id>`, red `<describe>` pill, warns `Unreleased changes on <tag> / → Routes to <tag>`.
   - Wanted `<tag>` absent (`404`) -> opens `/r/<stable>/operator/?robot=<id>`, red pill, warns `Release <tag> not deployed / → Defaults to stable (<stable>)`.
   - Untagged history -> opens `/r/<stable>/operator/?robot=<id>`, red pill, warns `Checkout is not a release / → Defaults to stable (<stable>)`.
   - Fallback `<stable>` itself is absent (`404`) -> `railGate` returns `"refused"`, replacing **Start Interface** / **Connect** with `Release <stable> is not deployed` while keeping **Stop Interface** active if the robot is already running.

## Hosting channels, additive deploys, and guards

### Three Hosting channel mechanisms

| Mechanism | Entrypoint | Channel / URL | Serves rails? | Purpose |
| --- | --- | --- | --- | --- |
| Live production site | `npm run deploy:hosting` (clean `v*` tag in `release.json`) | `live` (`https://<project-id>.web.app`) | Yes (`/r/<tag>/operator/`) | Multi-version fleet lobby and immutable release rails. |
| Manual staging preview | `npm run deploy:hosting -- --preview` (any branch, dirty tree, or tag) | `rails-<slug>` (30-day TTL) | No (routes all cards to `/operator/`) | Staging lobby edits or testing a release candidate without touching live rails. |
| Robot watcher autodeploy | `./launch_interface.sh -f` (`firebase_hosting_autodeploy.js`) | `branch-<slug>` or `local-branch-<slug>` (30-day TTL) | No (whole-site `dist-firebase/` upload) | Edit-save-reload loop on an onboarded development robot checked out on a branch. Skipped on detached `HEAD` tags (`hostingChannel.js`). |

### Additive assembly (`deployHosting.js` + `hostingVersion.js`)

Each Firebase Hosting version is a full site snapshot. [`scripts/deployHosting.js`](../scripts/deployHosting.js) and [`scripts/hostingVersion.js`](../scripts/hostingVersion.js) (`publishAdditively`) avoid rebuilding historical tags on every release:

- **Rail retention (`release.json`)**: `assembleRails()` compiles `/r/<tag>/` from `HEAD` and caches a copy in `.rails-cache/<tag>/` (gitignored). Other tags in `release.json` are copied from `.rails-cache/` if present locally; otherwise `deployHosting.js` verifies `HEAD /r/<rail>/manifest.json` returns `200` on the live site and clones them server-side via the Firebase Hosting REST API `versions:clone` endpoint (`include.regexes: ["^/r/<rail>/.*$"]`). Removing a tag from `release.json` omits it from the clone filter and prunes `/r/<old-tag>/` atomically.
- **`.rails-cache/` overwrite caveat**: `publishAdditively` uploads everything in `dist-firebase/` on top of the server-side clone, while `checkPublishedRail()` checks commit immutability **only for `HEAD`'s own `tag`**. Use `--rail-only` (`npm run deploy:hosting -- --rail-only`) from a clean `<older-tag>` checkout when intentionally populating `.rails-cache/<older-tag>/` (e.g., bootstrapping a new Firebase project); delete `.rails-cache/` if its provenance is uncertain.
- **Lobby rebuild vs. carry (`stableRail.js` + `lobbyPlan`)**: [`scripts/stableRail.js`](../scripts/stableRail.js) parses `<owner>/<repo>` from `git remote get-url origin` and queries `GET https://api.github.com/repos/<owner>/<repo>/releases/latest` (using `GITHUB_TOKEN` when set). On a live deploy:
  - When `tag === stable` (or `liveHasRelease === false` on an empty Firebase project), `/` (`index.html`, `/lobby.json`) and `/operator/` are rebuilt from `HEAD` with `PUBLIC_STABLE_RAIL=stable`.
  - When `tag !== stable` (pre-releases `alpha`/`beta`/`rc`, older patches, or unreleased tags), `carryRoot: true` clones all non-`/r/` paths from the live Hosting version (`^/(r|[^r].*|r[^/].*)$`), leaving `/` and `/operator/` untouched.

### Automated release and rules guards

1. **Clean release tag guard (`checkoutTag`)**: Live deploys require `git status --porcelain` to be completely empty (**including untracked files**) and `HEAD` to match an exact `v*` tag retained in `release.json`. When `--origin` is omitted and `checkoutTag()` returns `tag: null` (branch, modified file, or untracked file), `deployHosting.js` **silently sets `options.preview = true`** (`rails-<slug>`) instead of aborting; passing `--origin https://<project-id>.web.app` forces an immediate error.
1. **Rail immutability guard (`checkPublishedRail`)**: Fetches `/r/<tag>/manifest.json` before building and aborts if `/r/<tag>/` is already live with a different `commit` SHA (unless `--republish` is passed).
1. **Default rail retention guard (`checkCarriedLobby` & `stable` check)**: Aborts live deploys if GitHub **Latest** (`stable`) is omitted from `release.json` (downgraded to a warning under `--dry-run`), and when carrying the live lobby, reads `/lobby.json` and aborts if `lobby.stable` is omitted from `release.json`.
1. **Raw CLI predeploy gate ([`scripts/requireLiveHosting.js`](../scripts/requireLiveHosting.js))**: Registered as `hosting.predeploy` in `firebase.json`. Blocks raw `firebase deploy` / `firebase deploy --only hosting` unless `.firebaserc` matches `PUBLIC_FIREBASE_PROJECT_ID` in `.env`, `HEAD` is a clean tag in `release.json`, and `dist-firebase/` locally contains `index.html`, `operator/index.html`, and **every** rail in `release.json`. Allows `firebase hosting:channel:deploy` once `.firebaserc` matches `.env`.
1. **Database rules deploy gate ([`scripts/deployRules.js`](../scripts/deployRules.js))**: `npm run deploy:rules` syncs `.firebaserc`, fetches the live ruleset, prints a normalized unified diff against `database.rules.json`, requires interactive confirmation (`-- --no-check` for unattended runs), runs `npm run test:firebase-rules` against an ephemeral local Database Emulator, and uploads only on pass.

## Test suites

- **`npm test` / `npm run test:offline`** (runs in CI via `.github/workflows/test.yaml`; needs no credentials or emulators):
  - `test/hosting/hosting-backend.test.mjs` — additive `versions:clone` filters, header conversion, `deployHosting.js` assembly, and `--rail-only`.
  - `test/hosting/release-guards.test.mjs` — `checkoutTag`, immutability, `checkCarriedLobby`, and `requireLiveHosting.js` process-tree checks.
  - `test/hosting/build-identity.test.mjs` — `RELEASE_TAG`, `buildFromDescribe`, `lobbyManifest`, and `railManifest`.
  - `test/hosting/lobby-routing.test.mjs` — `servesRails`, `railFor`, `routedRail`, `useRailAvailable` caching/retry, `buildWarning`, and `railGate`.
  - `test/security/rules-deploy.test.mjs` — `deployRules.js` normalization, diffing, prompt gating, and `--no-check`.
  - `test/admin/firebase-permissions.test.mjs` — `firebasePermissions.js` user/robot grant diffing, alias migration, and cleanup.
  - `test/admin/upload-map.test.mjs` — `uploadMap.js` YAML/PGM validation and atomic dual operator/robot grant patches.
- **`npm run test:emulated`** (starts ephemeral local Firebase Hosting and Database emulators; requires `java` on `PATH`):
  - `test/hosting/hosting-routes.test.mjs` (`runHostingRoutes.mjs`) — end-to-end HTTP status and `Cache-Control` header verification across `/`, `/operator/`, and `/r/<tag>/**`.
  - `test/security/firebase-database-rules.test.mjs` (`runDatabaseRules.mjs`) — **currently covers `robots/$fleetId/build`, `robots/$fleetId/power`, and operator seat rules only**. Agents modifying `database.rules.json` rules for `uids`, `assignments`, `control`, `maps`, `rooms`, or `operators` must add positive and negative test cases to `firebase-database-rules.test.mjs`; passing `npm run deploy:rules` alone will not exercise uncovered paths.
