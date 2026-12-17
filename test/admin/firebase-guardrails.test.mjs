/**
 * Offline unit tests for Firebase RTDB operational guardrails:
 *   1. Refusing silent robot UID rebinding in onboarding unless --force-rebind.
 *   2. Detecting systemd daemon unit User/WorkingDirectory mismatches.
 *   3. Fleet-wide RTDB invariant auditing (1-to-1 robot/UID bindings and stale
 *      occupied/launching status).
 *
 * Run through `node --test test/admin/firebase-guardrails.test.mjs` or
 * `npm run test:admin`.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, suite, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../.."
);

/** Temp directories created during tests, removed when the suite completes. */
const tempDirs = [];

after(() => {
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

/**
 * Create a disposable directory under the OS temp root.
 *
 * @param {string} prefix Directory name prefix.
 * @returns {string} Absolute path to the temporary directory.
 */
function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
    tempDirs.push(dir);
    return dir;
}

/**
 * Load the guardrails module under test.
 *
 * @returns {Record<string, Function>} Exported helper functions.
 */
function loadGuardrails() {
    return require("../../scripts/firebaseGuardrails.js");
}

/**
 * Load the fleet audit module under test.
 *
 * @returns {Record<string, Function>} Exported audit functions.
 */
function loadAudit() {
    return require("../../scripts/firebaseAudit.js");
}

suite("Robot UID rebind guard (evaluateRobotBinding)", () => {
    test("allows fresh onboarding when neither assignment nor robot uid exists", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4034",
            existingRobotUid: null,
            existingAssignment: null,
            forceRebind: false,
        });

        assert.equal(result.action, "bind");
        assert.deepEqual(result.conflicts, []);
    });

    test("returns noop when assignment and robot uid already match", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4034",
            existingRobotUid: "uid-4034",
            existingAssignment: { role: "robot", name: "stretch-se4-4034" },
            forceRebind: false,
        });

        assert.equal(result.action, "noop");
        assert.deepEqual(result.conflicts, []);
    });

    test("refuses silent rebind when /robots/<fleetId>/uid belongs to another uid", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4024",
            existingRobotUid: "uid-4034",
            existingAssignment: null,
            forceRebind: false,
        });

        assert.equal(result.action, "refuse");
        assert.equal(result.conflicts.length, 1);
        assert.equal(result.conflicts[0].code, "robot_uid_mismatch");
        assert.match(result.conflicts[0].message, /uid-4034/);
        assert.match(result.conflicts[0].message, /--force-rebind/);
    });

    test("refuses silent rebind when /assignments/<uid> belongs to a different robot", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4024",
            existingRobotUid: null,
            existingAssignment: { role: "robot", name: "stretch-se4-4024" },
            forceRebind: false,
        });

        assert.equal(result.action, "refuse");
        assert.equal(result.conflicts.length, 1);
        assert.equal(result.conflicts[0].code, "uid_assignment_mismatch");
        assert.match(result.conflicts[0].message, /stretch-se4-4024/);
        assert.match(result.conflicts[0].message, /--force-rebind/);
    });

    test("reports both conflicts when robot uid and assignment both collide", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4024",
            existingRobotUid: "uid-4034",
            existingAssignment: { role: "robot", name: "stretch-se4-4024" },
            forceRebind: false,
        });

        assert.equal(result.action, "refuse");
        assert.deepEqual(
            result.conflicts.map((c) => c.code),
            ["robot_uid_mismatch", "uid_assignment_mismatch"]
        );
    });

    test("allows rebind when forceRebind is explicitly true", () => {
        const { evaluateRobotBinding } = loadGuardrails();
        const result = evaluateRobotBinding({
            fleetId: "stretch-se4-4034",
            uid: "uid-4024",
            existingRobotUid: "uid-4034",
            existingAssignment: { role: "robot", name: "stretch-se4-4024" },
            forceRebind: true,
        });

        assert.equal(result.action, "bind");
        assert.equal(result.conflicts.length, 2);
    });

    test("onboard_firebase_robot.sh documents --force-rebind in --help", () => {
        const output = execFileSync(
            "bash",
            [path.join(repoRoot, "onboard_firebase_robot.sh"), "--help"],
            { encoding: "utf8" }
        );
        assert.match(output, /--force-rebind/);
    });
});

suite("Systemd daemon unit ownership mismatch (checkDaemonUnitMismatch)", () => {
    const sampleUnit = [
        "[Unit]",
        "Description=Stretch Web Teleop Onboard Firebase Daemon",
        "",
        "[Service]",
        "Type=simple",
        "User=lamsey",
        "WorkingDirectory=/home/lamsey/ament_ws/src/stretch4_web_teleop",
        "ExecStart=/usr/bin/node /home/lamsey/ament_ws/src/stretch4_web_teleop/scripts/stretch_firebase_daemon.js",
        "",
    ].join("\n");

    test("reports no mismatch when User and WorkingDirectory match", () => {
        const { checkDaemonUnitMismatch } = loadGuardrails();
        const result = checkDaemonUnitMismatch(
            sampleUnit,
            "lamsey",
            "/home/lamsey/ament_ws/src/stretch4_web_teleop"
        );

        assert.equal(result.mismatch, false);
        assert.equal(result.unitUser, "lamsey");
        assert.equal(
            result.unitWorkdir,
            "/home/lamsey/ament_ws/src/stretch4_web_teleop"
        );
        assert.deepEqual(result.reasons, []);
    });

    test("detects User and WorkingDirectory mismatch for a second dev user", () => {
        const { checkDaemonUnitMismatch } = loadGuardrails();
        const result = checkDaemonUnitMismatch(
            sampleUnit,
            "shehab",
            "/home/shehab/ament_ws/src/stretch4_web_teleop"
        );

        assert.equal(result.mismatch, true);
        assert.equal(result.reasons.length, 2);
        assert.match(result.reasons[0], /User=lamsey/);
        assert.match(result.reasons[1], /WorkingDirectory=/);
    });

    test("normalizes trailing slashes in WorkingDirectory", () => {
        const { checkDaemonUnitMismatch } = loadGuardrails();
        const result = checkDaemonUnitMismatch(
            sampleUnit,
            "lamsey",
            "/home/lamsey/ament_ws/src/stretch4_web_teleop/"
        );

        assert.equal(result.mismatch, false);
    });

    test("checkDaemonUnitFile handles missing and mismatched unit files", () => {
        const { checkDaemonUnitFile } = loadGuardrails();
        const dir = makeTempDir("daemon-unit");
        const missing = checkDaemonUnitFile(
            path.join(dir, "missing.service"),
            "lamsey",
            "/home/lamsey/ament_ws/src/stretch4_web_teleop"
        );
        assert.equal(missing.exists, false);
        assert.equal(missing.mismatch, false);

        const unitPath = path.join(dir, "stretch-web-teleop-daemon.service");
        fs.writeFileSync(unitPath, sampleUnit, "utf8");
        const found = checkDaemonUnitFile(
            unitPath,
            "shehab",
            "/home/shehab/ament_ws/src/stretch4_web_teleop"
        );
        assert.equal(found.exists, true);
        assert.equal(found.mismatch, true);
        assert.equal(found.reasons.length, 2);
    });

    test("firebaseGuardrails CLI exits non-zero on daemon unit mismatch with --check-daemon-unit", () => {
        const dir = makeTempDir("daemon-cli");
        const unitPath = path.join(dir, "stretch-web-teleop-daemon.service");
        fs.writeFileSync(unitPath, sampleUnit, "utf8");

        const proc = spawnSync(
            process.execPath,
            [
                path.join(repoRoot, "scripts/firebaseGuardrails.js"),
                "check-daemon-unit",
                "--unit",
                unitPath,
                "--user",
                "shehab",
                "--workdir",
                "/home/shehab/ament_ws/src/stretch4_web_teleop",
            ],
            { encoding: "utf8" }
        );
        assert.equal(proc.status, 1);
        assert.match(proc.stderr, /User=lamsey/);
    });
});

suite("Fleet-wide RTDB invariant audit (auditFleetBindings)", () => {
    const NOW_MS = Date.UTC(2026, 11, 17, 16, 0, 0);
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

    test("passes with no errors or warnings on a consistent fleet snapshot", () => {
        const { auditFleetBindings } = loadAudit();
        const report = auditFleetBindings(
            {
                assignments: {
                    "uid-4034": { role: "robot", name: "stretch-se4-4034" },
                    "uid-4024": { role: "robot", name: "stretch-se4-4024" },
                    alice: { robots: { "stretch-se4-4034": true } },
                },
                robots: {
                    "stretch-se4-4034": {
                        uid: "uid-4034",
                        status: "standby",
                        last_updated: NOW_MS - 48 * 60 * 60 * 1000,
                    },
                    "stretch-se4-4024": {
                        uid: "uid-4024",
                        status: "occupied",
                        last_updated: NOW_MS - 5 * 60 * 1000,
                    },
                },
            },
            { nowMs: NOW_MS, staleActiveMs: SIX_HOURS_MS }
        );

        assert.deepEqual(report.errors, []);
        assert.deepEqual(report.warnings, []);
    });

    test("detects mismatched robot uid, duplicate uid, orphaned assignment, and stale occupied status", () => {
        const { auditFleetBindings } = loadAudit();
        const report = auditFleetBindings(
            {
                assignments: {
                    "uid-4034": { role: "robot", name: "stretch-se4-4034" },
                    "uid-4024": { role: "robot", name: "stretch-se4-4024" },
                },
                robots: {
                    "stretch-se4-4034": {
                        uid: "uid-4024",
                        status: "occupied",
                        last_updated: NOW_MS - 48 * 60 * 60 * 1000,
                    },
                    "stretch-se4-4024": {
                        uid: "uid-4024",
                        status: "offline",
                        last_updated: NOW_MS - 48 * 60 * 60 * 1000,
                    },
                },
            },
            { nowMs: NOW_MS, staleActiveMs: SIX_HOURS_MS }
        );

        const errorCodes = report.errors.map((e) => e.code);
        assert.ok(errorCodes.includes("robot_assignment_mismatch"));
        assert.ok(errorCodes.includes("duplicate_robot_uid"));
        assert.ok(errorCodes.includes("orphaned_robot_assignment"));

        const warningCodes = report.warnings.map((w) => w.code);
        assert.ok(warningCodes.includes("stale_active_status"));
        assert.equal(report.warnings.length, 1);
        assert.equal(report.warnings[0].fleetId, "stretch-se4-4034");
    });

    test("detects robot record missing uid and stale launching status", () => {
        const { auditFleetBindings } = loadAudit();
        const report = auditFleetBindings(
            {
                assignments: {},
                robots: {
                    "stretch-se4-4099": {
                        status: "launching",
                        last_updated: NOW_MS - 12 * 60 * 60 * 1000,
                    },
                },
            },
            { nowMs: NOW_MS, staleActiveMs: SIX_HOURS_MS }
        );

        assert.deepEqual(
            report.errors.map((e) => e.code),
            ["robot_missing_uid"]
        );
        assert.deepEqual(
            report.warnings.map((w) => w.code),
            ["stale_active_status"]
        );
    });
});
