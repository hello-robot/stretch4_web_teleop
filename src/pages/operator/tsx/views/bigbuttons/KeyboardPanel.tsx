/**
 * The keyboard and gamepad panel, after the MuJoCo simulator's: a WASD / QE keycap
 * cluster that lights up with the keys held (and drives when clicked), and the list of
 * every command, built from the same binding tables the keys run on.
 */

import React from "react";
import {
    AXES,
    AxisGroup,
    KEY_ACTIONS,
    keyLabel,
} from "../../teleop_input/bindings";
import {
    teleopInputMixer,
    useMixerSnapshot,
} from "../../teleop_input/TeleopInputMixer";
import { GAMEPAD_BINDINGS } from "../../teleop_input/useTeleopInputs";

const CLUSTER: { key: string; glyph: string; label: string }[][] = [
    [
        { key: "q", glyph: "↺", label: "Turn left" },
        { key: "w", glyph: "↑", label: "Forward" },
        { key: "e", glyph: "↻", label: "Turn right" },
    ],
    [
        { key: "a", glyph: "←", label: "Left" },
        { key: "s", glyph: "↓", label: "Back" },
        { key: "d", glyph: "→", label: "Right" },
    ],
];

const ARM_CLUSTER: { key: string; glyph: string; label: string }[][] = [
    [
        { key: "u", glyph: "⤒", label: "Lift up" },
        { key: "k", glyph: "⇥", label: "Arm out" },
    ],
    [
        { key: "j", glyph: "⤓", label: "Lift down" },
        { key: "h", glyph: "⇤", label: "Arm in" },
    ],
];

const VKey = ({
    k,
    glyph,
    label,
    held,
}: {
    k: string;
    glyph: string;
    label: string;
    held: boolean;
}) => {
    const pressing = React.useRef(false);
    const release = () => {
        if (!pressing.current) return;
        pressing.current = false;
        teleopInputMixer.keyUp(k);
    };
    return (
        <button
            type="button"
            tabIndex={-1}
            className={`ov-vkey ${held ? "is-held" : ""}`}
            aria-label={`${label} (${k.toUpperCase()})`}
            title={`${label} (${k.toUpperCase()})`}
            onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault(); // keep focus off, so Space still means Stop
                pressing.current = true;
                teleopInputMixer.keyDown(k);
            }}
            onPointerUp={release}
            onPointerLeave={release}
            onPointerCancel={release}
            onContextMenu={(event) => event.preventDefault()}
        >
            <span className="ov-vkey__cap">{k.toUpperCase()}</span>
            <span className="ov-vkey__glyph" aria-hidden="true">
                {glyph}
            </span>
        </button>
    );
};

export const KeyCluster = ({
    onHelp,
    helpOpen,
}: {
    onHelp: () => void;
    helpOpen: boolean;
}) => {
    const { heldKeys } = useMixerSnapshot();
    return (
        <div className="ov-keyclusters">
            <div className="ov-keycluster" role="group" aria-label="Drive keys">
                {CLUSTER.flat().map((key) => (
                    <VKey
                        key={key.key}
                        k={key.key}
                        glyph={key.glyph}
                        label={key.label}
                        held={heldKeys.has(key.key)}
                    />
                ))}
            </div>
            <div
                className="ov-keycluster ov-keycluster--arm"
                role="group"
                aria-label="Arm keys"
            >
                {ARM_CLUSTER.flat().map((key) => (
                    <VKey
                        key={key.key}
                        k={key.key}
                        glyph={key.glyph}
                        label={key.label}
                        held={heldKeys.has(key.key)}
                    />
                ))}
                <button
                    type="button"
                    tabIndex={-1}
                    className={`ov-vkey ov-vkey--help ${helpOpen ? "is-held" : ""}`}
                    aria-label="Show keyboard commands"
                    aria-expanded={helpOpen}
                    onClick={onHelp}
                >
                    <span className="ov-vkey__cap">?</span>
                </button>
            </div>
        </div>
    );
};

const GROUP_ORDER: AxisGroup[] = ["Base", "Arm", "Wrist", "Gripper"];

/** Every keyboard and gamepad command, with live key highlights. */
export const CommandsLegend = () => {
    const { heldKeys, gamepad } = useMixerSnapshot();
    const kbd = (key: string) => (
        <kbd key={key} className={heldKeys.has(key) ? "is-held" : ""}>
            {keyLabel(key)}
        </kbd>
    );
    return (
        <div className="ov-legend">
            <section aria-labelledby="ov-legend-keyboard">
                <h3 id="ov-legend-keyboard">Keyboard</h3>
                {GROUP_ORDER.map((group) => (
                    <div className="ov-legend__group" key={group}>
                        <h4>{group}</h4>
                        {AXES.filter((axis) => axis.group === group).map(
                            (axis) => (
                                <div className="ov-legend__row" key={axis.id}>
                                    <span className="ov-legend__keys">
                                        {kbd(axis.pos)}
                                        <span className="ov-legend__sep">
                                            /
                                        </span>
                                        {kbd(axis.neg)}
                                    </span>
                                    <span>{axis.label}</span>
                                </div>
                            )
                        )}
                    </div>
                ))}
                <div className="ov-legend__group">
                    <h4>Other</h4>
                    {KEY_ACTIONS.map((action) => (
                        <div className="ov-legend__row" key={action.id}>
                            <span className="ov-legend__keys">
                                {kbd(action.key)}
                            </span>
                            <span>{action.label}</span>
                        </div>
                    ))}
                </div>
                <p className="ov-legend__note">
                    Keys combine: W + A drives diagonally, W + Q arcs, U lifts
                    while you drive. After Stop, let go of every key before
                    driving again.
                </p>
            </section>
            <section aria-labelledby="ov-legend-gamepad">
                <h3 id="ov-legend-gamepad">Gamepad</h3>
                <p className={`ov-legend__pad ${gamepad ? "is-live" : ""}`}>
                    <span className="ov-dot" aria-hidden="true" />
                    {gamepad
                        ? gamepad.id
                        : "No gamepad. Connect one and press any button."}
                </p>
                {GAMEPAD_BINDINGS.map((binding) => (
                    <div className="ov-legend__row" key={binding.control}>
                        <span className="ov-legend__keys">
                            <kbd>{binding.control}</kbd>
                        </span>
                        <span>{binding.label}</span>
                    </div>
                ))}
            </section>
        </div>
    );
};

/** Small status line: whether the keyboard and gamepad are live. */
export const InputStatus = ({
    keyboard,
    gamepadEnabled,
}: {
    keyboard: boolean;
    gamepadEnabled: boolean;
}) => {
    const { gamepad } = useMixerSnapshot();
    return (
        <div className="ov-inputstatus" aria-live="polite">
            <span
                className={`ov-dot ${keyboard ? "is-live" : ""}`}
                aria-hidden="true"
            />
            <span>{keyboard ? "Keyboard on" : "Keyboard off"}</span>
            {gamepadEnabled && (
                <>
                    <span
                        className={`ov-dot ${gamepad ? "is-live" : ""}`}
                        aria-hidden="true"
                    />
                    <span title={gamepad?.id}>
                        {gamepad ? "Gamepad connected" : "No gamepad"}
                    </span>
                </>
            )}
        </div>
    );
};
