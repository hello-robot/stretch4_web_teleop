#!/usr/bin/env node

/**
 * Operational guardrails for Firebase robot onboarding and daemon management:
 *   - Prevents silent rebinding of an existing robot fleetId or Auth UID unless
 *     `--force-rebind` is explicitly requested.
 *   - Detects when the installed systemd daemon unit points to a different
 *     Linux user or repository checkout than the current caller.
 */

const fs = require("node:fs");

/**
 * Normalize a filesystem path for comparison by stripping trailing slashes
 * (except for the root directory `/`).
 *
 * @param {string|null|undefined} dirPath Candidate directory path.
 * @returns {string} Normalized directory path, or empty string if absent.
 */
function normalizeDirPath(dirPath) {
    if (typeof dirPath !== "string") return "";
    const trimmed = dirPath.trim();
    if (!trimmed) return "";
    return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Evaluate whether binding `(fleetId, uid)` in RTDB is safe, a no-op, or a
 * conflicting rebind that requires `--force-rebind`.
 *
 * @param {{
 *   fleetId: string,
 *   uid: string,
 *   existingRobotUid: string|null|undefined,
 *   existingAssignment: {role?: string, name?: string}|null|undefined,
 *   forceRebind?: boolean,
 * }} params Current RTDB state and desired binding.
 * @returns {{
 *   action: "noop" | "bind" | "refuse",
 *   conflicts: {code: string, message: string}[],
 * }} Decision and any detected conflicts.
 */
function evaluateRobotBinding({
    fleetId,
    uid,
    existingRobotUid,
    existingAssignment,
    forceRebind = false,
}) {
    const conflicts = [];

    const hasRobotUid =
        typeof existingRobotUid === "string" && existingRobotUid.length > 0;
    const robotUidMatches = hasRobotUid && existingRobotUid === uid;
    if (hasRobotUid && !robotUidMatches) {
        conflicts.push({
            code: "robot_uid_mismatch",
            message:
                `/robots/${fleetId}/uid is already bound to Auth UID "${existingRobotUid}" ` +
                `(this .env authenticates as "${uid}"). Re-run with --force-rebind to overwrite.`,
        });
    }

    const hasAssignment =
        existingAssignment !== null &&
        existingAssignment !== undefined &&
        typeof existingAssignment === "object";
    const assignmentMatches =
        hasAssignment &&
        existingAssignment.role === "robot" &&
        existingAssignment.name === fleetId;
    if (hasAssignment && !assignmentMatches) {
        const currentDesc =
            existingAssignment.role === "robot" && existingAssignment.name
                ? `robot "${existingAssignment.name}"`
                : `role="${existingAssignment.role || "unknown"}"`;
        conflicts.push({
            code: "uid_assignment_mismatch",
            message:
                `/assignments/${uid} is already assigned to ${currentDesc} ` +
                `(cannot bind to "${fleetId}"). Re-run with --force-rebind to overwrite.`,
        });
    }

    if (robotUidMatches && assignmentMatches) {
        return { action: "noop", conflicts: [] };
    }
    if (conflicts.length > 0 && !forceRebind) {
        return { action: "refuse", conflicts };
    }
    return { action: "bind", conflicts };
}

/**
 * Parse `User=` and `WorkingDirectory=` from a systemd unit file and compare
 * them against the caller's user and checkout directory.
 *
 * @param {string} unitContent Raw contents of the `.service` file.
 * @param {string} expectedUser Current Linux username.
 * @param {string} expectedWorkdir Current repository root directory.
 * @returns {{
 *   mismatch: boolean,
 *   unitUser: string|null,
 *   unitWorkdir: string|null,
 *   reasons: string[],
 * }} Comparison result.
 */
function checkDaemonUnitMismatch(unitContent, expectedUser, expectedWorkdir) {
    let unitUser = null;
    let unitWorkdir = null;

    for (const rawLine of String(unitContent || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith(";")) continue;
        const eq = line.indexOf("=");
        if (eq === -1) continue;
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();
        if (key === "User") unitUser = value;
        else if (key === "WorkingDirectory") unitWorkdir = value;
    }

    const reasons = [];
    const normExpectedUser = (expectedUser || "").trim();
    const normExpectedDir = normalizeDirPath(expectedWorkdir);
    const normUnitDir = normalizeDirPath(unitWorkdir);

    if (unitUser && normExpectedUser && unitUser !== normExpectedUser) {
        reasons.push(
            `Installed daemon runs as User=${unitUser} (current user is ${normExpectedUser}).`
        );
    }
    if (normUnitDir && normExpectedDir && normUnitDir !== normExpectedDir) {
        reasons.push(
            `Installed daemon uses WorkingDirectory=${unitWorkdir} (current checkout is ${expectedWorkdir}).`
        );
    }

    return {
        mismatch: reasons.length > 0,
        unitUser,
        unitWorkdir,
        reasons,
    };
}

/**
 * Read a systemd unit file from disk and check for User/WorkingDirectory
 * mismatches against the caller.
 *
 * @param {string} unitPath Path to the systemd `.service` file.
 * @param {string} expectedUser Current Linux username.
 * @param {string} expectedWorkdir Current repository root directory.
 * @returns {{
 *   exists: boolean,
 *   mismatch: boolean,
 *   unitUser: string|null,
 *   unitWorkdir: string|null,
 *   reasons: string[],
 * }} Comparison result including whether the unit file exists.
 */
function checkDaemonUnitFile(unitPath, expectedUser, expectedWorkdir) {
    if (!unitPath || !fs.existsSync(unitPath)) {
        return {
            exists: false,
            mismatch: false,
            unitUser: null,
            unitWorkdir: null,
            reasons: [],
        };
    }
    const content = fs.readFileSync(unitPath, "utf8");
    return {
        exists: true,
        ...checkDaemonUnitMismatch(content, expectedUser, expectedWorkdir),
    };
}

/**
 * Parse a JSON string returned by `firebase database:get`, treating `"null"`
 * or empty strings as `null`.
 *
 * @param {string|undefined} raw Raw JSON output from Firebase CLI.
 * @returns {unknown} Parsed value or `null`.
 */
function parseRtdbJson(raw) {
    if (!raw || raw.trim() === "" || raw.trim() === "null") return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Parse `--key value` and boolean `--flag` CLI arguments.
 *
 * @param {string[]} args Arguments after the subcommand.
 * @returns {Record<string, string|boolean>} Parsed flag map.
 */
function parseFlags(args) {
    const out = {};
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith("--")) continue;
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
            out[key] = next;
            i += 1;
        } else {
            out[key] = true;
        }
    }
    return out;
}

/**
 * CLI entrypoint for shell scripts (`check-binding` and `check-daemon-unit`).
 *
 * @param {string[]} argv Arguments after `node scripts/firebaseGuardrails.js`.
 * @returns {number} Exit code (`0` on ok/no-mismatch, `1` on conflict/mismatch).
 */
function main(argv) {
    const [subcommand, ...rest] = argv;
    const flags = parseFlags(rest);

    if (subcommand === "check-binding") {
        const result = evaluateRobotBinding({
            fleetId: String(flags["fleet-id"] || ""),
            uid: String(flags.uid || ""),
            existingRobotUid: parseRtdbJson(
                typeof flags["existing-robot-uid"] === "string"
                    ? flags["existing-robot-uid"]
                    : ""
            ),
            existingAssignment: parseRtdbJson(
                typeof flags["existing-assignment"] === "string"
                    ? flags["existing-assignment"]
                    : ""
            ),
            forceRebind: flags["force-rebind"] === true || flags["force-rebind"] === "1",
        });

        if (result.action === "refuse") {
            for (const conflict of result.conflicts) {
                console.error(`ERROR: ${conflict.message}`);
            }
            return 1;
        }
        return 0;
    }

    if (subcommand === "check-daemon-unit") {
        const result = checkDaemonUnitFile(
            String(flags.unit || ""),
            String(flags.user || ""),
            String(flags.workdir || "")
        );
        if (result.mismatch) {
            for (const reason of result.reasons) {
                console.error(`WARNING: ${reason}`);
            }
            return 1;
        }
        return 0;
    }

    console.error(
        "Usage: node scripts/firebaseGuardrails.js <check-binding|check-daemon-unit> [flags]"
    );
    return 1;
}

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}

module.exports = {
    checkDaemonUnitFile,
    checkDaemonUnitMismatch,
    evaluateRobotBinding,
};
