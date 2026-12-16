/**
 * Remote sleep and wake as a card presents it, exercised offline.
 *
 * robotPower.ts decides what the power control does and what it says while a
 * command is carried out, from what the robot's ESP32 writes to the database.
 * Getting it wrong offers a Wake that can't work, or shuts a robot down that
 * was meant to sleep, so each case here is a state the ESP32 really publishes.
 *
 * Run through `npm run test:hosting:lobby`.
 */

import assert from "node:assert/strict";
import { suite, test } from "node:test";

import "./jsonImports.mjs";

const {
    ACK_TIMEOUT_MS,
    BOOT_TTL_MS,
    newCommandId,
    PENDING_TTL_MS,
    robotPower,
    SETTLE_MS,
    WAKE_NOT_CONFIGURED,
    WAKE_UNREACHABLE,
} = await import("../../src/pages/home/tsx/robotPower.ts");
const { presenceFor } = await import("../../src/pages/home/tsx/robotModel.ts");

const KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const OLD_KEY = "ZbCdEfGhIjKlMnOpQrStUvWxYz012345";
const NOW = 1_800_000_000_000;

/** A power record whose ESP32 was heard from a second ago. */
const record = (power_state, { status = {}, command, ack } = {}) => ({
    power_system_status: {
        power_state,
        online: true,
        last_seen: NOW - 1000,
        heartbeat_s: 5,
        ...status,
    },
    power_system_requests: { power_command: command, power_command_ack: ack },
});
const command = (action, age = 1000) => ({
    action,
    id: "c1",
    acknowledged: false,
    ts: NOW - age,
});
const ack = (action, result, age = 500) => ({
    action,
    id: "c1",
    result,
    at: NOW - age,
});
const view = (rec, daemonOnline) =>
    robotPower({ [KEY]: rec }, daemonOnline, NOW);

suite("what the power control does", () => {
    test("without remote power: shut down when up, a disabled wake when not", () => {
        for (const power of [undefined, {}, { [KEY]: {} }]) {
            assert.deepEqual(robotPower(power, true, NOW).control, {
                action: "shutdown",
            });
            assert.deepEqual(robotPower(power, false, NOW).control, {
                action: "wake",
                blocked: WAKE_NOT_CONFIGURED,
            });
        }
    });

    test("with remote power: sleep when awake, wake when asleep", () => {
        assert.deepEqual(view(record("active"), true).control, {
            action: "sleep",
            robotKey: KEY,
        });
        const asleep = view(record("sleeping"), false);
        assert.deepEqual(asleep.control, { action: "wake", robotKey: KEY });
        assert.equal(asleep.activity, null);
    });

    test("asleep offers Wake while the server still lists the daemon as online", () => {
        const power = view(record("sleeping"), true);
        assert.equal(power.control.action, "wake");
    });

    test("an ESP32 that has gone quiet can't wake the robot", () => {
        const quiet = (status) => record("sleeping", { status });
        for (const status of [
            { last_seen: NOW - 15_001 },
            { online: false, power_state: "shutting_down" },
        ]) {
            assert.deepEqual(view(quiet(status), false).control, {
                action: "wake",
                blocked: WAKE_UNREACHABLE,
            });
            assert.deepEqual(view(quiet(status), true).control, {
                action: "shutdown",
            });
        }
        assert.equal(
            view(quiet({ last_seen: NOW - 15_000 }), false).control.robotKey,
            KEY,
        );
    });

    test("a slower heartbeat is given longer", () => {
        const slow = { last_seen: NOW - 60_000, heartbeat_s: 30 };
        assert.equal(
            view(record("sleeping", { status: slow }), false).control.robotKey,
            KEY,
        );
    });

    test("with the power board link down, the daemon decides", () => {
        assert.deepEqual(view(record("unknown"), true).control, {
            action: "shutdown",
        });
        assert.deepEqual(view(record("unknown"), false).control, {
            action: "wake",
            robotKey: KEY,
        });
    });

    test("a replaced robot key left in the database is not used", () => {
        const power = {
            [OLD_KEY]: record("sleeping", { status: { last_seen: NOW - 9e6 } }),
            [KEY]: record("active"),
            "not-a-key": record("sleeping", { status: { last_seen: NOW } }),
        };
        assert.deepEqual(robotPower(power, true, NOW).control, {
            action: "sleep",
            robotKey: KEY,
        });
    });
});

suite("what an offline daemon is blamed on", () => {
    const presence = (power) =>
        presenceFor("offline", false, robotPower(power, false, NOW).awake);

    test("an awake robot: only its server is offline", () => {
        assert.equal(presence({ [KEY]: record("active") }), "server-offline");
    });

    test("asleep, shut down or gone quiet: the robot is offline", () => {
        for (const rec of [
            record("sleeping"),
            record("going_to_sleep"),
            record("shutting_down"),
            record("active", { status: { last_seen: NOW - 15_001 } }),
            record("active", { status: { online: false } }),
        ]) {
            assert.equal(presence({ [KEY]: rec }), "robot-offline");
        }
    });

    test("nothing to tell them apart: just offline", () => {
        for (const power of [undefined, {}, { [KEY]: record("unknown") }]) {
            assert.equal(presence(power), "offline");
        }
    });

    test("a daemon that is up is never called offline", () => {
        for (const awake of [true, false, null]) {
            assert.equal(presenceFor("standby", false, awake), "idle");
            assert.equal(presenceFor("online", false, awake), "ready");
            assert.equal(presenceFor("online", true, awake), "in-use");
        }
    });
});

test("a record stamped in the future can't take the robot's place", () => {
    const forged = record("sleeping", { status: { last_seen: NOW + 9e9 } });
    assert.deepEqual(
        robotPower({ [OLD_KEY]: forged, [KEY]: record("active") }, true, NOW)
            .control,
        { action: "sleep", robotKey: KEY },
    );
    assert.deepEqual(robotPower({ [OLD_KEY]: forged }, true, NOW).control, {
        action: "shutdown",
    });
    // A browser whose clock estimate is a little behind still sees the robot.
    const early = record("active", { status: { last_seen: NOW + 2000 } });
    assert.equal(view(early, true).control.robotKey, KEY);
});

suite("sleeping and waking, from the request to the end", () => {
    test("sleep", () => {
        const steps = [
            ["active", { command: command("sleep") }, "sleeping"],
            [
                "active",
                { command: command("sleep"), ack: ack("sleep", "pending") },
                "sleeping",
            ],
            // The ack is seen before the status it goes with.
            [
                "active",
                { command: command("sleep"), ack: ack("sleep", "done") },
                "sleeping",
            ],
            [
                "going_to_sleep",
                { command: command("sleep"), ack: ack("sleep", "done", 30_000) },
                "sleeping",
            ],
            [
                "sleeping",
                { command: command("sleep"), ack: ack("sleep", "done", 40_000) },
                null,
            ],
        ];
        for (const [state, rest, activity] of steps) {
            const power = view(record(state, rest), true);
            assert.equal(power.activity, activity, state);
            assert.equal(power.failure, null, state);
        }
    });

    test("a robot put to sleep some other way reads as sleeping too", () => {
        assert.equal(view(record("going_to_sleep"), true).activity, "sleeping");
    });

    test("wake lasts until the daemon reports in", () => {
        const steps = [
            ["sleeping", { command: command("wake") }, false, "waking"],
            [
                "sleeping",
                { command: command("wake"), ack: ack("wake", "done") },
                false,
                "waking",
            ],
            [
                "active",
                { command: command("wake"), ack: ack("wake", "done", 40_000) },
                false,
                "waking",
            ],
            [
                "active",
                { command: command("wake"), ack: ack("wake", "done", 45_000) },
                true,
                null,
            ],
        ];
        for (const [state, rest, daemonOnline, activity] of steps) {
            const power = view(record(state, rest), daemonOnline);
            assert.equal(power.activity, activity, state);
            assert.equal(power.failure, null, state);
        }
    });

    test("a wake is over once the daemon has reported in, though it drops again", () => {
        const doneAt = NOW - 30_000;
        const woken = (state) => ({
            [KEY]: record(state, {
                command: command("wake", 35_000),
                ack: ack("wake", "done", 30_000),
            }),
        });
        const dropped = robotPower(woken("active"), false, NOW, doneAt + 20_000);
        assert.equal(dropped.activity, null);
        assert.equal(dropped.failure, null);
        assert.equal(presenceFor("offline", false, dropped.awake), "server-offline");
        // Put back to sleep with its power button: not a wake that failed.
        const asleep = robotPower(woken("sleeping"), false, NOW, doneAt + 20_000);
        assert.equal(asleep.activity, null);
        assert.equal(asleep.failure, null);
        // Last heard from before it slept: still booting.
        const booting = robotPower(woken("active"), false, NOW, doneAt - 60_000);
        assert.equal(booting.activity, "waking");
    });

    test("a new command is not settled by the last one's ack", () => {
        const power = view(
            record("sleeping", {
                command: { ...command("wake"), id: "c2" },
                ack: ack("sleep", "done", 60_000),
            }),
            false,
        );
        assert.equal(power.activity, "waking");
    });
});

suite("a command that did not work ends, and says why", () => {
    const failure = (rec, daemonOnline) => {
        const power = view(rec, daemonOnline);
        assert.equal(power.activity, null);
        return power.failure;
    };

    test("the robot's own answers", () => {
        for (const [result, reason] of [
            ["failed", /did not change/],
            ["rejected", /shutting down/],
            ["expired", /too late/],
            ["invalid", /did not understand/],
        ]) {
            const got = failure(
                record("active", {
                    command: command("sleep"),
                    ack: ack("sleep", result),
                }),
                true,
            );
            assert.equal(got.id, "c1");
            assert.equal(got.action, "sleep");
            assert.match(got.reason, reason);
        }
    });

    test("no answer, or one stuck at pending", () => {
        assert.match(
            failure(
                record("active", { command: command("sleep", ACK_TIMEOUT_MS) }),
                true,
            ).reason,
            /did not acknowledge/,
        );
        assert.match(
            failure(
                record("active", {
                    command: command("sleep"),
                    ack: ack("sleep", "pending", PENDING_TTL_MS),
                }),
                true,
            ).reason,
            /did not change/,
        );
    });

    test("the robot has 10 s to acknowledge, and longer to carry it out", () => {
        assert.equal(ACK_TIMEOUT_MS, 10_000);
        const sent = { command: command("sleep", ACK_TIMEOUT_MS - 1) };
        assert.equal(view(record("active", sent), true).activity, "sleeping");
        const slow = {
            command: command("sleep", 60_000),
            ack: ack("sleep", "pending", 59_000),
        };
        assert.equal(view(record("active", slow), true).activity, "sleeping");
    });

    test("a command withdrawn after no answer stays failed", () => {
        const withdrawn = {
            ...command("sleep", ACK_TIMEOUT_MS + 1000),
            acknowledged: true,
        };
        assert.match(
            failure(record("active", { command: withdrawn }), true).reason,
            /did not acknowledge/,
        );
        // Unless the robot had taken it just before, and its answer was late.
        const late = { command: withdrawn, ack: ack("sleep", "pending") };
        assert.equal(view(record("active", late), true).activity, "sleeping");
    });

    test("a wake that falls back asleep, or whose daemon never connects", () => {
        const woken = (state, age) =>
            record(state, {
                command: command("wake"),
                ack: ack("wake", "done", age),
            });
        assert.match(
            failure(woken("sleeping", SETTLE_MS), false).reason,
            /did not start/,
        );
        assert.match(
            failure(woken("active", BOOT_TTL_MS), false).reason,
            /did not connect/,
        );
    });

    test("a command typed into the console without a ts is no failure", () => {
        const { ts: _ts, ...untimed } = command("wake");
        assert.equal(
            failure(record("sleeping", { command: untimed }), false),
            null,
        );
    });
});

test("command ids are ones the robot accepts, and differ", () => {
    const ids = new Set(Array.from({ length: 50 }, newCommandId));
    assert.equal(ids.size, 50);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_.:-]{1,39}$/);
});
