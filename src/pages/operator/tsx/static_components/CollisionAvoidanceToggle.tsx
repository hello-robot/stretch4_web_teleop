import React, { useEffect, useState } from "react";
import "operator/css/CollisionAvoidanceToggle.css";
import { collisionAvoidanceFunctionProvider } from "..";
import { CollisionAvoidanceState } from "../function_providers/CollisionAvoidanceFunctionProvider";

/**
 * Pilot drive toggle for collision avoidance: whether base commands go through the collision
 * monitor. Shows the state the robot reports, and is disabled when no monitor is running.
 */
export const CollisionAvoidanceToggle: React.FC = () => {
    const [state, setState] = useState<CollisionAvoidanceState>(
        collisionAvoidanceFunctionProvider.getState()
    );

    useEffect(
        () =>
            collisionAvoidanceFunctionProvider.setStateChangeCallback(setState),
        []
    );

    const { onClick } = collisionAvoidanceFunctionProvider.provideFunctions();

    const status = !state.collisionMonitorActive
        ? "unavailable"
        : state.enabled
          ? "on"
          : "off";
    const ariaLabel = !state.collisionMonitorActive
        ? "Collision avoidance unavailable: no collision monitor running"
        : "Collision avoidance";

    return (
        <button
            type="button"
            className={`collision-avoidance-toggle collision-avoidance-toggle--${status}`}
            role="switch"
            aria-checked={state.collisionMonitorActive && state.enabled}
            aria-label={ariaLabel}
            disabled={!state.collisionMonitorActive}
            // Act on pointer down: a click can be lost on
            // touch screens when the drive pad re-renders between press and release.
            onPointerDown={(e) => {
                e.stopPropagation();
                onClick();
            }}
        >
            <span className="collision-avoidance-toggle-label">
                Collision avoidance
            </span>
            <span className="collision-avoidance-toggle-row">
                <span
                    className="collision-avoidance-toggle-track"
                    aria-hidden="true"
                >
                    <span className="collision-avoidance-toggle-knob" />
                </span>
                <span
                    className="collision-avoidance-toggle-state"
                    aria-hidden="true"
                >
                    {status === "unavailable"
                        ? "N/A"
                        : status === "on"
                          ? "On"
                          : "Off"}
                </span>
            </span>
        </button>
    );
};
