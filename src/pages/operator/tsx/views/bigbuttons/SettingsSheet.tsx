/** The Big Buttons view's Customize sheet. Settings save as they change. */

import React from "react";
import { Segmented } from "../shared/controls";
import type { MotionGroup } from "../shared/MotionPad";
import {
    resetViewSettings,
    updateViewSettings,
    useViewSettings,
} from "../shared/viewSettings";

const GROUP_LABELS: Record<MotionGroup, string> = {
    base: "Base (drive and turn)",
    arm: "Lift and arm",
    wrist: "Wrist",
    gripper: "Gripper",
};

const Toggle = ({
    label,
    hint,
    checked,
    onChange,
}: {
    label: string;
    hint?: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
}) => (
    <label className="ov-toggle">
        <input
            type="checkbox"
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
        />
        <span className="ov-toggle__track" aria-hidden="true" />
        <span className="ov-toggle__text">
            <span>{label}</span>
            {hint && <small>{hint}</small>}
        </span>
    </label>
);

export const SettingsSheet = ({ onClose }: { onClose: () => void }) => {
    const settings = useViewSettings();
    const closeRef = React.useRef<HTMLButtonElement>(null);
    React.useEffect(() => {
        closeRef.current?.focus();
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [onClose]);

    return (
        <div className="ov-sheet-backdrop" onClick={onClose}>
            <div
                className="ov-sheet"
                role="dialog"
                aria-modal="true"
                aria-labelledby="ov-settings-title"
                onClick={(event) => event.stopPropagation()}
            >
                <header className="ov-sheet__head">
                    <h2 id="ov-settings-title">Customize</h2>
                    <button
                        ref={closeRef}
                        type="button"
                        className="ov-btn"
                        onClick={onClose}
                    >
                        Done
                    </button>
                </header>
                <div className="ov-sheet__body">
                    <section>
                        <h3>Controls</h3>
                        <Segmented
                            label="Show"
                            value={settings.controls}
                            options={[
                                { value: "buttons", label: "Big buttons" },
                                { value: "both", label: "Buttons + keys" },
                                { value: "keyboard", label: "Keyboard" },
                            ]}
                            onChange={(controls) =>
                                updateViewSettings({
                                    controls,
                                    showKeyHints:
                                        controls !== "buttons"
                                            ? true
                                            : settings.showKeyHints,
                                })
                            }
                        />
                        <Segmented
                            label="Button size"
                            value={settings.buttonSize}
                            options={[
                                { value: "m", label: "Medium" },
                                { value: "l", label: "Large" },
                                { value: "xl", label: "Extra large" },
                            ]}
                            onChange={(buttonSize) =>
                                updateViewSettings({ buttonSize })
                            }
                        />
                        <Segmented
                            label="Controls side"
                            value={settings.controlsSide}
                            options={[
                                { value: "left", label: "Left" },
                                { value: "right", label: "Right" },
                            ]}
                            onChange={(controlsSide) =>
                                updateViewSettings({ controlsSide })
                            }
                        />
                        <Toggle
                            label="Show button names"
                            hint="Voice Control can say a button's name even when it is hidden"
                            checked={settings.showLabels}
                            onChange={(showLabels) =>
                                updateViewSettings({ showLabels })
                            }
                        />
                        <Toggle
                            label="Show keys on buttons"
                            checked={settings.showKeyHints}
                            onChange={(showKeyHints) =>
                                updateViewSettings({ showKeyHints })
                            }
                        />
                        <Toggle
                            label="Show the 3D view"
                            hint="The robot inside what its head cameras see in 3D"
                            checked={settings.show3D}
                            onChange={(show3D) =>
                                updateViewSettings({ show3D })
                            }
                        />
                        <Toggle
                            label="Show the second camera"
                            hint="The small camera you can swap with the large one"
                            checked={settings.showInsetCamera}
                            onChange={(showInsetCamera) =>
                                updateViewSettings({ showInsetCamera })
                            }
                        />
                    </section>
                    <section>
                        <h3>Pointing</h3>
                        <Toggle
                            label="Dwell to press"
                            hint="Rest the pointer on a button to press it; move off to let go. For head pointers and eye trackers."
                            checked={settings.dwell}
                            onChange={(dwell) => updateViewSettings({ dwell })}
                        />
                        {settings.dwell && (
                            <label className="ov-range">
                                <span>
                                    Dwell time{" "}
                                    <strong>
                                        {(settings.dwellMs / 1000).toFixed(1)} s
                                    </strong>
                                </span>
                                <input
                                    type="range"
                                    min={300}
                                    max={2500}
                                    step={100}
                                    value={settings.dwellMs}
                                    onChange={(event) =>
                                        updateViewSettings({
                                            dwellMs: Number(event.target.value),
                                        })
                                    }
                                />
                            </label>
                        )}
                    </section>
                    <section>
                        <h3>Joints shown</h3>
                        {(Object.keys(GROUP_LABELS) as MotionGroup[]).map(
                            (group) => (
                                <Toggle
                                    key={group}
                                    label={GROUP_LABELS[group]}
                                    checked={settings.groups[group]}
                                    onChange={(checked) => {
                                        const groups = {
                                            ...settings.groups,
                                            [group]: checked,
                                        };
                                        // Keep at least one group, so Stop stays on screen.
                                        if (Object.values(groups).some(Boolean))
                                            updateViewSettings({ groups });
                                    }}
                                />
                            )
                        )}
                    </section>
                    <section>
                        <h3>Keyboard and gamepad</h3>
                        <Toggle
                            label="Keyboard drives the robot"
                            checked={settings.keyboardEnabled}
                            onChange={(keyboardEnabled) =>
                                updateViewSettings({ keyboardEnabled })
                            }
                        />
                        <Toggle
                            label="Gamepad drives the robot"
                            checked={settings.gamepadEnabled}
                            onChange={(gamepadEnabled) =>
                                updateViewSettings({ gamepadEnabled })
                            }
                        />
                    </section>
                    <button
                        type="button"
                        className="ov-btn ov-btn--ghost"
                        onClick={resetViewSettings}
                    >
                        Reset to defaults
                    </button>
                </div>
            </div>
        </div>
    );
};
