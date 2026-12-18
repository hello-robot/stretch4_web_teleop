#!/usr/bin/env node

/**
 * Fleet-wide Realtime Database invariant auditor.
 *
 * Checks that `/robots/<fleetId>/uid` and `/assignments/<uid>` form a clean
 * 1-to-1 bijection across all robots, and warns about robots stuck in
 * `occupied` or `launching` with stale `last_updated` timestamps.
 *
 * Usage:
 *   npm run firebase:audit
 */

const path = require("node:path");

const {
    authenticateAdmin,
    createAdminClients,
    fetchAdminSnapshot,
    isPlainObject,
    readFirebaseEnv,
} = require("./firebaseAdminClient");

const DEFAULT_STALE_ACTIVE_MS = 6 * 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(["occupied", "launching"]);

/**
 * Audit a Realtime Database snapshot for robot binding invariants and stale
 * active statuses.
 *
 * @param {{
 *   assignments?: Record<string, unknown>,
 *   robots?: Record<string, unknown>,
 * }} snapshot RTDB subtrees for `/assignments` and `/robots`.
 * @param {{nowMs?: number, staleActiveMs?: number}} [options] Timing thresholds.
 * @returns {{
 *   errors: {code: string, fleetId?: string, uid?: string, message: string}[],
 *   warnings: {code: string, fleetId?: string, message: string}[],
 * }} Audit report.
 */
function auditFleetBindings(snapshot, options = {}) {
    const nowMs =
        typeof options.nowMs === "number" ? options.nowMs : Date.now();
    const staleActiveMs =
        typeof options.staleActiveMs === "number"
            ? options.staleActiveMs
            : DEFAULT_STALE_ACTIVE_MS;

    const assignments = isPlainObject(snapshot?.assignments)
        ? snapshot.assignments
        : {};
    const robots = isPlainObject(snapshot?.robots) ? snapshot.robots : {};

    const errors = [];
    const warnings = [];
    const uidToRobots = new Map();

    for (const [fleetId, record] of Object.entries(robots)) {
        if (!isPlainObject(record)) continue;

        const uid = typeof record.uid === "string" ? record.uid.trim() : "";
        if (!uid) {
            errors.push({
                code: "robot_missing_uid",
                fleetId,
                message: `/robots/${fleetId} has no uid bound.`,
            });
        } else {
            if (!uidToRobots.has(uid)) uidToRobots.set(uid, []);
            uidToRobots.get(uid).push(fleetId);

            const assignment = assignments[uid];
            if (
                !isPlainObject(assignment) ||
                assignment.role !== "robot" ||
                assignment.name !== fleetId
            ) {
                const actual = isPlainObject(assignment)
                    ? `role=${assignment.role || "unset"} name=${assignment.name || "unset"}`
                    : "missing";
                errors.push({
                    code: "robot_assignment_mismatch",
                    fleetId,
                    uid,
                    message: `/robots/${fleetId}/uid is "${uid}", but /assignments/${uid} is ${actual} (expected role=robot name=${fleetId}).`,
                });
            }
        }

        const status = typeof record.status === "string" ? record.status : "";
        if (ACTIVE_STATUSES.has(status)) {
            const lastUpdated =
                typeof record.last_updated === "number"
                    ? record.last_updated
                    : null;
            if (lastUpdated === null || nowMs - lastUpdated > staleActiveMs) {
                const ageDesc =
                    lastUpdated === null
                        ? "no last_updated timestamp"
                        : `last updated ${Math.round((nowMs - lastUpdated) / 3600000)}h ago`;
                warnings.push({
                    code: "stale_active_status",
                    fleetId,
                    message: `/robots/${fleetId} has status="${status}" (${ageDesc}).`,
                });
            }
        }
    }

    for (const [uid, fleetIds] of uidToRobots.entries()) {
        if (fleetIds.length > 1) {
            errors.push({
                code: "duplicate_robot_uid",
                uid,
                message: `Auth UID "${uid}" is bound to multiple robots: ${fleetIds.join(", ")}.`,
            });
        }
    }

    for (const [uid, assignment] of Object.entries(assignments)) {
        if (!isPlainObject(assignment) || assignment.role !== "robot") continue;
        const fleetId =
            typeof assignment.name === "string" ? assignment.name.trim() : "";
        const robotRecord = fleetId && isPlainObject(robots[fleetId]) ? robots[fleetId] : null;
        if (!fleetId || !robotRecord || robotRecord.uid !== uid) {
            errors.push({
                code: "orphaned_robot_assignment",
                fleetId: fleetId || undefined,
                uid,
                message: `/assignments/${uid} names robot "${fleetId || "<empty>"}", but /robots/${fleetId || "<empty>"}/uid is "${robotRecord?.uid || "missing"}".`,
            });
        }
    }

    return { errors, warnings };
}

/**
 * Run the fleet audit against the live Firebase project configured in `.env`.
 *
 * @returns {Promise<number>} Exit code (`0` when no errors, `1` when errors exist).
 */
async function main() {
    const repoRoot = path.join(__dirname, "..");
    const env = readFirebaseEnv(repoRoot);
    await authenticateAdmin(env.projectId);
    const clients = createAdminClients(env.databaseOrigin);
    const snapshot = await fetchAdminSnapshot(env.projectId, clients);
    const report = auditFleetBindings(snapshot);

    for (const warning of report.warnings) {
        console.warn(`[WARN]  ${warning.code}: ${warning.message}`);
    }
    for (const error of report.errors) {
        console.error(`[ERROR] ${error.code}: ${error.message}`);
    }

    if (report.errors.length === 0) {
        console.log(
            `RTDB audit passed (${Object.keys(snapshot.robots || {}).length} robots checked, ${report.warnings.length} warnings).`
        );
        return 0;
    }

    console.error(
        `RTDB audit failed: ${report.errors.length} error(s), ${report.warnings.length} warning(s).`
    );
    return 1;
}

if (require.main === module) {
    main()
        .then((code) => process.exit(code))
        .catch((err) => {
            console.error("ERROR:", err.message);
            process.exit(1);
        });
}

module.exports = {
    DEFAULT_STALE_ACTIVE_MS,
    auditFleetBindings,
};
