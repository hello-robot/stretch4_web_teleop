/**
 * Remote sleep and wake, as the robot's ESP32 serves it at
 * `robots/<fleetId>/power/<robotKey>`.
 *
 * The ESP32 stays on while the robot's computer sleeps, so it can be asked to
 * wake a robot whose daemon is offline. The contract is in
 * stretch_firmware_ii/arduino/hello_esp/README.md, "Firebase".
 *
 * Everything here is derived from the database, so a transition survives a
 * page reload and reads the same on every dashboard that is open.
 */

export type PowerCommandAction = "sleep" | "wake";

/** `power_system_status`: written by the robot every `heartbeat_s`. */
export interface PowerStatus {
    power_state?: string;
    online?: boolean;
    last_seen?: number;
    heartbeat_s?: number;
}

/** `power_system_requests/power_command`: written by the app. */
export interface PowerCommand {
    action?: string;
    id?: string;
    acknowledged?: boolean;
    ts?: number;
}

/** `power_system_requests/power_command_ack`: written by the robot. */
export interface PowerCommandAck {
    id?: string;
    action?: string;
    result?: string;
    at?: number;
}

/** Shape of `robots/{id}/power/{robotKey}` in RTDB. */
export interface PowerRecord {
    power_system_status?: PowerStatus;
    power_system_requests?: {
        power_command?: PowerCommand;
        power_command_ack?: PowerCommandAck;
    };
}

/** What the power control on a card does when it is confirmed. */
export type PowerControl =
    | { action: PowerCommandAction; robotKey: string }
    /** The daemon's own shutdown, for a robot without remote power. */
    | { action: "shutdown" }
    /** Wake is shown, but there is nothing that could carry it out. */
    | { action: "wake"; blocked: string };

export interface RobotPower {
    /** The transition in progress, if any. */
    activity: "sleeping" | "waking" | null;
    /**
     * Whether the robot's computer is on, going by the ESP32. False when the
     * ESP32 has gone quiet too. Null when nothing can say: the robot has no
     * remote power, or its ESP32 has lost the power board.
     */
    awake: boolean | null;
    control: PowerControl;
    /**
     * The last command, when it did not do what was asked. `reason` says what
     * the robot did, and reads on from its name: "did not ...", "is ...".
     */
    failure: { id: string; action: PowerCommandAction; reason: string } | null;
}

/** Robot keys, as `Esp32Firebase.KEY_SHAPE` and database.rules.json have them. */
const ROBOT_KEY = /^[A-Za-z0-9_-]{22,64}$/;

const DEFAULT_HEARTBEAT_S = 5;
/** Heartbeats missed before the ESP32 counts as offline. */
const MISSED_HEARTBEATS = 3;
/** Slack for this browser's estimate of the server's clock. */
const CLOCK_SLACK_MS = 10_000;

/**
 * How long the robot gets to acknowledge a command. It would still act on the
 * command for 60 s (CMD_MAX_AGE_MS), so one given up on has to be withdrawn.
 */
export const ACK_TIMEOUT_MS = 10_000;
/** The robot gives up on a command after 120 s; the rest is slack for the write. */
export const PENDING_TTL_MS = 130_000;
/** The ack and the status are separate writes, so one can be seen first. */
export const SETTLE_MS = 10_000;
/** From the start of a wake to the robot's daemon reporting in. */
export const BOOT_TTL_MS = 120_000;

export const WAKE_NOT_CONFIGURED =
    "Remote wake is not set up for this robot. Turn it on with its power button.";
export const WAKE_UNREACHABLE =
    "This robot is shut down or off the network, so it can't be woken remotely. Turn it on with its power button.";

/**
 * The robot's power record, and the robot key it is stored under.
 *
 * A robot that was given a new key leaves the old record behind until someone
 * deletes it, so the record with the latest heartbeat is the live one.
 *
 * The robot key is all it takes to write here, so anyone can add a record
 * under a key of their own. The robot stamps its heartbeats with the server's
 * time, so one from the future is not a robot's, and would outrank it for good.
 *
 * @param power `robots/{id}/power`, or undefined when the robot has none.
 * @returns The live record, or null when no robot has published one.
 */
const livePower = (
    power: Record<string, PowerRecord> | undefined,
    now: number
): { robotKey: string; record: PowerRecord } | null => {
    const published = Object.entries(power ?? {})
        .filter(
            ([key, record]) =>
                ROBOT_KEY.test(key) &&
                typeof record?.power_system_status?.last_seen === "number" &&
                record.power_system_status.last_seen <= now + CLOCK_SLACK_MS
        )
        .sort(
            ([, a], [, b]) =>
                b.power_system_status!.last_seen! -
                a.power_system_status!.last_seen!
        );
    return published.length
        ? { robotKey: published[0][0], record: published[0][1] }
        : null;
};

/** The `power_state`s in which the robot's computer is off or on its way there. */
const KNOWN_OFF = ["going_to_sleep", "sleeping", "shutting_down"];

const FAILURES: Record<string, string> = {
    failed: "did not change its power state",
    rejected: "is shutting down",
    expired: "received the request too late",
    invalid: "did not understand the request",
};

type CommandProgress =
    | { state: "running"; action: PowerCommandAction }
    | { state: "settled" }
    | {
          state: "failed";
          id: string;
          action: PowerCommandAction;
          reason: string;
      };

/** How far the last command got, and why it failed if it did. */
const commandProgress = (
    record: PowerRecord,
    daemonOnline: boolean,
    now: number,
    daemonSeenAt: number
): CommandProgress => {
    const settled: CommandProgress = { state: "settled" };
    const command = record.power_system_requests?.power_command;
    const ack = record.power_system_requests?.power_command_ack;
    const { id, action } = command ?? {};
    if (!id || (action !== "sleep" && action !== "wake")) return settled;

    const running: CommandProgress = { state: "running", action };
    const failed = (reason: string): CommandProgress => ({
        state: "failed",
        id,
        action,
        reason,
    });

    if (ack?.id !== id) {
        // Typed into the console without a ts, its age can't be known.
        if (typeof command?.ts !== "number") return settled;
        return now - command.ts < ACK_TIMEOUT_MS
            ? running
            : failed("did not acknowledge the request");
    }

    const age = now - (ack.at ?? 0);
    if (ack.result === "pending") {
        return age < PENDING_TTL_MS ? running : failed(FAILURES.failed);
    }
    if (ack.result !== "done") {
        return failed(FAILURES[ack.result ?? ""] ?? FAILURES.failed);
    }

    const powerState = record.power_system_status?.power_state;
    if (action === "sleep") {
        return powerState === "active" && age < SETTLE_MS ? running : settled;
    }
    // "done" is the start of the wake: the computer still has to boot, and the
    // robot goes back to sleep if it doesn't. Once the daemon has reported in
    // the wake is over, even if it has gone offline again since.
    if (daemonOnline || daemonSeenAt > (ack.at ?? 0)) return settled;
    if (powerState === "sleeping" || powerState === "going_to_sleep") {
        return age < SETTLE_MS
            ? running
            : age < BOOT_TTL_MS
              ? failed("did not start its computer")
              : settled;
    }
    return age < BOOT_TTL_MS
        ? running
        : failed("is awake, but its web teleop server did not connect");
};

/**
 * What a card shows and offers for a robot's power.
 *
 * @param power `robots/{id}/power`, or undefined when the robot has none.
 * @param daemonOnline Whether the robot's daemon reports any status but offline.
 * @param now Server time in ms. The robot's timestamps are server timestamps.
 * @param daemonSeenAt When the daemon last reported a status (`last_updated`).
 *     Losing the daemon does not change it.
 */
export const robotPower = (
    power: Record<string, PowerRecord> | undefined,
    daemonOnline: boolean,
    now: number,
    daemonSeenAt = 0
): RobotPower => {
    const live = livePower(power, now);
    const withoutRemotePower = (reason: string): PowerControl =>
        daemonOnline
            ? { action: "shutdown" }
            : { action: "wake", blocked: reason };
    if (!live) {
        return {
            activity: null,
            awake: null,
            control: withoutRemotePower(WAKE_NOT_CONFIGURED),
            failure: null,
        };
    }

    const { robotKey, record } = live;
    const status = record.power_system_status!;
    const heartbeatMs = (status.heartbeat_s || DEFAULT_HEARTBEAT_S) * 1000;
    const reachable =
        status.online !== false &&
        now - status.last_seen! <= MISSED_HEARTBEATS * heartbeatMs;
    const goingToSleep =
        reachable && status.power_state === "going_to_sleep";
    const asleep =
        goingToSleep || (reachable && status.power_state === "sleeping");

    // A daemon the server hasn't noticed is gone still reads as online.
    const progress = commandProgress(
        record,
        daemonOnline && !asleep,
        now,
        daemonSeenAt
    );

    let control: PowerControl;
    if (!reachable) {
        control = withoutRemotePower(WAKE_UNREACHABLE);
    } else if (asleep) {
        control = { action: "wake", robotKey };
    } else if (status.power_state === "active") {
        control = { action: "sleep", robotKey };
    } else {
        // The ESP32 has lost the power board and can't say. Go by the daemon.
        control = daemonOnline
            ? { action: "shutdown" }
            : { action: "wake", robotKey };
    }

    let awake: boolean | null = false;
    if (reachable && status.power_state === "active") awake = true;
    else if (reachable && !KNOWN_OFF.includes(status.power_state ?? "")) {
        awake = null;
    }

    return {
        awake,
        activity:
            progress.state === "running"
                ? progress.action === "sleep"
                    ? "sleeping"
                    : "waking"
                : goingToSleep
                  ? "sleeping"
                  : null,
        control,
        failure:
            progress.state === "failed"
                ? {
                      id: progress.id,
                      action: progress.action,
                      reason: progress.reason,
                  }
                : null,
    };
};

/**
 * A new id for a power command. The robot acts on each id once, and takes up
 * to 39 letters, digits or `-_.:`.
 *
 * Not crypto.randomUUID(), which is missing where the robot serves the
 * dashboard over plain http.
 */
export const newCommandId = (): string =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0")
    ).join("");
