/**
 * Small controls the new views add to Classic's: a segmented choice for the Customize
 * sheet, and stepping the speed from the keyboard and gamepad.
 */

import React from "react";
import { PROFILE_SCALES, SpeedProfile } from "shared/util";

interface SegmentedOption<T> {
    value: T;
    label: string;
    title?: string;
}

export function Segmented<T extends string | number>({
    label,
    options,
    value,
    onChange,
}: {
    label: string;
    options: SegmentedOption<T>[];
    value: T;
    onChange: (value: T) => void;
}) {
    return (
        <div className="ov-seg" role="radiogroup" aria-label={label}>
            <span className="ov-seg__label" aria-hidden="true">
                {label}
            </span>
            <div className="ov-seg__options">
                {options.map((option) => (
                    <button
                        key={String(option.value)}
                        type="button"
                        role="radio"
                        aria-checked={option.value === value}
                        aria-label={`${label} ${option.label}`}
                        title={option.title ?? option.label}
                        className={option.value === value ? "is-on" : ""}
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
        </div>
    );
}

const SPEEDS: SpeedProfile[] = ["slow", "medium", "fast"];

/** The next speed up or down from a scale, clamped at the ends. */
export function stepSpeed(scale: number, direction: 1 | -1): number {
    const index = Math.max(
        0,
        SPEEDS.findIndex((s) => PROFILE_SCALES[s] === scale)
    );
    const next = Math.max(0, Math.min(SPEEDS.length - 1, index + direction));
    return PROFILE_SCALES[SPEEDS[next]];
}
