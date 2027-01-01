/**
 * A large press target for the Big Buttons and AI views.
 *
 * Built for operators who cannot hold a small pointer still:
 * - Its visible label is its accessible name, so iOS Voice Control ("Tap Lift up"),
 *   Windows Voice Access and screen readers find it by what it says.
 * - Pointer press and release drive hold-to-move. A click that arrives without a
 *   pointer press (Voice Control, Switch Control, a screen reader, Enter on a focused
 *   button) cannot hold, so it is reported separately as onAccessibleTap.
 * - Optional dwell: resting a mouse-like pointer (head pointer, eye tracker) on the
 *   button for dwellMs presses it, and moving off releases it. A ring fills while it waits.
 */

import React from "react";

export type BigButtonTone = "default" | "stop" | "accent" | "warning";

export interface BigButtonProps {
    label: string;
    icon?: React.ReactNode;
    /** Key that does the same, shown as a keycap when showKeyHint. */
    keyHint?: string;
    showKeyHint?: boolean;
    /** Moving now (pressed here, latched, or held on the keyboard or gamepad). */
    active?: boolean;
    /** limit / collision / slowed / blocked, from the button state map. */
    feedback?: "limit" | "collision" | "slowed" | "blocked";
    disabled?: boolean;
    /** Why it is disabled, appended to its tooltip. */
    disabledReason?: string;
    tone?: BigButtonTone;
    className?: string;
    onPress?: () => void;
    onRelease?: () => void;
    /** A click with no pointer press before it. Defaults to onPress. */
    onAccessibleTap?: () => void;
    /** Dwell to press, in ms; 0 or undefined disables it. */
    dwellMs?: number;
    pressed?: boolean;
    style?: React.CSSProperties;
    /** Show the label; hidden it stays the accessible name. */
    showLabel?: boolean;
}

/** Longest gap between a pointer press and its click for them to be the same gesture. */
const POINTER_CLICK_WINDOW_MS = 800;

export const BigButton = ({
    label,
    icon,
    keyHint,
    showKeyHint,
    active,
    feedback,
    disabled,
    disabledReason,
    tone = "default",
    className,
    onPress,
    onRelease,
    onAccessibleTap,
    dwellMs,
    pressed,
    style,
    showLabel = true,
}: BigButtonProps) => {
    const holding = React.useRef(false);
    const lastPointerDown = React.useRef(0);
    const dwellTimer = React.useRef<ReturnType<typeof setTimeout>>();
    const dwellFired = React.useRef(false);
    const [dwelling, setDwelling] = React.useState(false);

    const release = React.useCallback(() => {
        if (!holding.current) return;
        holding.current = false;
        onRelease?.();
    }, [onRelease]);

    const cancelDwell = React.useCallback(() => {
        clearTimeout(dwellTimer.current);
        dwellTimer.current = undefined;
        setDwelling(false);
    }, []);

    // Never leave motion running when the button goes away or is disabled mid-press.
    React.useEffect(() => {
        if (disabled) {
            cancelDwell();
            release();
        }
    }, [disabled, cancelDwell, release]);
    // On unmount, release with the latest handler, so a held press never outlives the button.
    const onReleaseRef = React.useRef(onRelease);
    onReleaseRef.current = onRelease;
    React.useEffect(
        () => () => {
            clearTimeout(dwellTimer.current);
            if (holding.current) onReleaseRef.current?.();
        },
        []
    );

    const press = () => {
        if (disabled) return;
        holding.current = true;
        onPress?.();
    };

    const classes = [
        "ov-bigbtn",
        `ov-bigbtn--${tone}`,
        active ? "is-active" : "",
        feedback ? `is-${feedback}` : "",
        dwelling ? "is-dwelling" : "",
        className ?? "",
    ]
        .filter(Boolean)
        .join(" ");

    const title = [
        label,
        keyHint && `(${keyHint.toUpperCase()})`,
        disabled && disabledReason,
    ]
        .filter(Boolean)
        .join(" ");

    return (
        <button
            type="button"
            className={classes}
            aria-label={label}
            aria-pressed={pressed}
            aria-disabled={disabled || undefined}
            title={title}
            style={
                dwellMs
                    ? ({
                          ...style,
                          "--ov-dwell-ms": `${dwellMs}ms`,
                      } as React.CSSProperties)
                    : style
            }
            onPointerDown={(event) => {
                if (event.button !== 0) return;
                lastPointerDown.current = Date.now();
                cancelDwell();
                dwellFired.current = false;
                press();
            }}
            onPointerUp={release}
            onPointerCancel={release}
            onPointerLeave={() => {
                cancelDwell();
                if (dwellFired.current) dwellFired.current = false;
                release();
            }}
            onPointerEnter={(event) => {
                if (!dwellMs || disabled || event.pointerType === "touch")
                    return;
                cancelDwell();
                setDwelling(true);
                dwellTimer.current = setTimeout(() => {
                    setDwelling(false);
                    dwellFired.current = true;
                    lastPointerDown.current = Date.now();
                    press();
                }, dwellMs);
            }}
            onClick={() => {
                if (disabled) return;
                if (
                    Date.now() - lastPointerDown.current <
                    POINTER_CLICK_WINDOW_MS
                )
                    return;
                (onAccessibleTap ?? onPress)?.();
            }}
            onContextMenu={(event) => event.preventDefault()}
        >
            {dwellMs ? (
                <span className="ov-bigbtn__dwell" aria-hidden="true" />
            ) : null}
            {/* Icon and name as one block, so they center together in any button shape. */}
            <span className="ov-bigbtn__content">
                {icon ? (
                    <span className="ov-bigbtn__icon" aria-hidden="true">
                        {icon}
                    </span>
                ) : null}
                {showLabel && <span className="ov-bigbtn__label">{label}</span>}
            </span>
            {showKeyHint && keyHint ? (
                <kbd className="ov-bigbtn__key" aria-hidden="true">
                    {keyHint.length === 1 ? keyHint.toUpperCase() : keyHint}
                </kbd>
            ) : null}
        </button>
    );
};
