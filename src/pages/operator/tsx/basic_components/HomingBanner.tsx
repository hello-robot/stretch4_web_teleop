import React, { useState, useCallback, useRef, useEffect } from "react";
import Check from "@mui/icons-material/Check";
import spinnerCalibrationWhite from "operator/icons/Spinner_Calibration.svg";
import spinnerCalibrationPrimary from "operator/icons/Spinner_Calibration_Primary.svg";
import { homeTheRobotFunctionProvider } from "../index";
import Ellipsis from "./Ellipsis";
import "operator/css/HomingBanner.css";

const SUCCESS_DURATION = 2000;
const HOME_REQUEST_TIMEOUT = 3000;

/** All the possible button functions */
export enum HomeTheRobotFunction {
    Home,
}

export interface HomeTheRobotFunctions {
    Home: () => void;
}

export interface HomingBannerProps {
    robotIsHomed: boolean;
    /** Disables the home button, since the driver rejects homing while runstopped. */
    isRunStopped?: boolean;
    /** Disables the home button while DrinkLock is active. */
    isDrinkLocked?: boolean;
    /** Fired whenever the banner finishes showing the success strip and applies full dismiss (`fullyDismissed`). */
    homingBannerDismissedSet?: (fullyDismissed: boolean) => void;
}

export const HomingBanner = (props: HomingBannerProps) => {

    // State to track if the driver is running the homing routine
    const [driverIsHoming, driverIsHomingSet] = useState(false);

    // State to track a home request until the driver switches to "homing" mode
    const [homeRequested, homeRequestedSet] = useState(false);

    const isCalibrating = driverIsHoming || homeRequested;

    // After homing completes, keep the banner visible for a success strip until this is true
    const [fullyDismissed, fullyDismissedSet] = useState(props.robotIsHomed);

    // Ref to the container element (for focus containment when hiding)
    const containerRef = useRef<HTMLDivElement>(null);

    // Previous `robotIsHomed` to detect false → true (start success timer only on transition)
    const prevHomedRef = useRef(props.robotIsHomed);

    // When the driver mode changes, update `driverIsHoming`.
    useEffect(() => {
        return homeTheRobotFunctionProvider.setDriverModeCallback((mode) => {
            if (mode === "homing") driverIsHomingSet(true);
            else if (mode !== "runstopped") driverIsHomingSet(false);
        });
    }, []);

    // When the hardware run stop engages, homing is aborted
    useEffect(() => {
        if (props.isRunStopped) driverIsHomingSet(false);
    }, [props.isRunStopped]);

    // When the user clicks the home button, start the calibration process
    const home = useCallback(() => {
        if (isCalibrating || props.isRunStopped || props.isDrinkLocked) {
            return;
        }
        homeRequestedSet(true);
        homeTheRobotFunctionProvider.provideFunctions(HomeTheRobotFunction.Home)!();
    }, [isCalibrating, props.isRunStopped, props.isDrinkLocked]);

    // Clear the home request once the driver starts homing, the robot is runstopped,
    // DrinkLock engages, or the driver never starts homing (request rejected)
    useEffect(() => {
        if (!homeRequested) return;
        if (driverIsHoming || props.isRunStopped || props.isDrinkLocked) {
            homeRequestedSet(false);
            return;
        }
        const timer = setTimeout(() => homeRequestedSet(false), HOME_REQUEST_TIMEOUT);
        return () => clearTimeout(timer);
    }, [homeRequested, driverIsHoming, props.isRunStopped, props.isDrinkLocked]);

    // When `robotIsHomed` updates: reset UI if un-homed; on first homing completion blur focus,
    // then show success for 2s before applying dismiss (`fullyDismissed`) styles
    useEffect(() => {
        if (!props.robotIsHomed) {
            prevHomedRef.current = false;
            fullyDismissedSet(false);
            homeRequestedSet(false);
            return;
        }

        homeRequestedSet(false);
        const root = containerRef.current;
        if (root?.contains(document.activeElement)) {
            (document.activeElement as HTMLElement).blur();
        }

        const wasHomed = prevHomedRef.current;
        prevHomedRef.current = true;

        if (wasHomed) {
            return;
        }

        setTimeout(() => {
            fullyDismissedSet(true);
        }, SUCCESS_DURATION);
    }, [props.robotIsHomed]);

    useEffect(() => {
        props.homingBannerDismissedSet?.(fullyDismissed);
    }, [fullyDismissed, props.homingBannerDismissedSet]);

    const showSuccess = props.robotIsHomed && !fullyDismissed;
    // Apply exit / inert styles only after success strip (or on load if already homed)
    const homedForCss = fullyDismissed;

    // Calc the CSS classes to apply to container
    const containerMods = homedForCss
        ? " homing-banner-container--homed"
        : showSuccess
            ? " homing-banner-container--success"
            : isCalibrating && !props.robotIsHomed
                ? " homing-banner-container--calibrating"
                : "";

    // Calc the CSS classes to apply to panel
    const bannerMods = homedForCss
        ? " homing-banner--homed"
        : showSuccess
            ? " homing-banner--success"
            : isCalibrating
                ? " homing-banner--calibrating"
                : "";

    // Calc the CSS classes to apply to button
    let buttonMods = "";
    if (showSuccess) {
        buttonMods = " homing-btn--success";
    } else if (isCalibrating) {
        buttonMods = " homing-btn--calibrating";
    }

    return (
        <div
            ref={containerRef}
            className={"homing-banner-container" + containerMods}
            {...(homedForCss ? { "aria-hidden": true, inert: "" } : {})}
        >
            <div className={"homing-banner" + bannerMods}>
                <div className="copywriting">
                    <div className="heading">Calibration required</div>
                    <div className="subheading">
                        {props.isRunStopped && !isCalibrating
                            ? "Release the run stop to start calibration."
                            : props.isDrinkLocked && !isCalibrating
                                ? "Go to Main Menu to \"Unlock DrinkLock\" in order to home the robot."
                                : "Please ensure Stretch has a 2ft clearance area in front its base."}
                    </div>
                </div>
                <div className="homing-btn-ghost" />
            </div>
            {/* CTA button */}
            <button
                type="button"
                className={"homing-btn" + buttonMods}
                onClick={home}
                disabled={
                    isCalibrating ||
                    showSuccess ||
                    homedForCss ||
                    ((props.isRunStopped || props.isDrinkLocked) && !isCalibrating)
                }
                aria-busy={!homedForCss && isCalibrating}
                tabIndex={homedForCss ? -1 : undefined}
            >
                {/* CTA copywriting (idle / calibrating / success) */}
                {showSuccess ? (
                    <div className="homing-btn-success-row">
                        <span className="homing-btn-success-text" aria-live="polite">
                            Calibration complete!
                        </span>
                        <Check className="homing-btn-success-icon" aria-hidden />
                    </div>
                ) : isCalibrating ? (
                    <>
                        <span>
                            Calibrating
                            <Ellipsis />
                        </span>
                    </>
                ) : (
                    <>
                        <span>Start calibration</span>
                    </>
                )}
                {/* Preload spinners so they don't "flash" into DOM (hidden during success) */}
                {!showSuccess && (
                    <span className="homing-btn-spinner-wrap" aria-hidden>
                        <img
                            src={spinnerCalibrationWhite}
                            alt=""
                            className={
                                "homing-btn-spinner" +
                                (isCalibrating ? "" : " homing-btn-spinner--active")
                            }
                        />
                        <img
                            src={spinnerCalibrationPrimary}
                            alt=""
                            className={
                                "homing-btn-spinner" +
                                (isCalibrating
                                    ? " homing-btn-spinner--active is-animating"
                                    : "")
                            }
                        />
                    </span>
                )}
            </button>
        </div>
    );
};
