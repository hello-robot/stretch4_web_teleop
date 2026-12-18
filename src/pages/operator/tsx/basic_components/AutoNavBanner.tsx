import React, { useEffect, useState } from "react";
import Close from "@mui/icons-material/Close";
import WarningAmber from "@mui/icons-material/WarningAmberRounded";
import { AnimatePresence, motion } from "framer-motion";
import { ActionState } from "shared/util";
import Ellipsis from "./Ellipsis";
import spinnerIcon from "operator/icons/Spinner_Calibration.svg";
import "operator/css/AutoNavBanner.css";

// How long a problem stays up if it isn't dismissed
const PROBLEM_DURATION = 15000;

export interface AutoNavBannerProps {
    /** Latest navigation status from the robot. */
    moveBaseState?: ActionState;
}

/**
 * Banner that shows when the robot is undocking for AutoNav, or why it couldn't.
 * @param props see {@link AutoNavBannerProps}
 */
export const AutoNavBanner = ({ moveBaseState }: AutoNavBannerProps) => {
    const [shown, shownSet] = useState<ActionState>();

    useEffect(() => {
        // Keep the banner up when the status clears, so there's time to read it
        if (!moveBaseState) return;
        const { alert_type, state } = moveBaseState;
        const isUndocking =
            alert_type === "info" && state !== "Navigation executing!";
        const isProblem = alert_type === "warning";
        shownSet(isUndocking || isProblem ? moveBaseState : undefined);
    }, [moveBaseState]);

    const isProblem = shown?.alert_type === "warning";

    useEffect(() => {
        if (!isProblem) return;
        const timer = setTimeout(() => shownSet(undefined), PROBLEM_DURATION);
        return () => clearTimeout(timer);
    }, [shown, isProblem]);

    return (
        <AnimatePresence>
            {shown && (
                <motion.div
                    className="autonav-banner"
                    role={isProblem ? "alert" : "status"}
                    initial={{ opacity: 0, x: "-50%", y: -12 }}
                    animate={{ opacity: 1, x: "-50%", y: 0 }}
                    exit={{ opacity: 0, x: "-50%", y: -12 }}
                    transition={{ duration: 0.25, ease: "easeOut" }}
                >
                    {isProblem ? (
                        <WarningAmber
                            className="autonav-banner-icon"
                            aria-hidden
                        />
                    ) : (
                        <img
                            src={spinnerIcon}
                            alt=""
                            className="autonav-banner-icon autonav-banner-spinner"
                        />
                    )}
                    <div className="autonav-banner-text">
                        <div className="autonav-banner-heading">
                            {shown.state}
                            {!isProblem && (
                                <>
                                    &nbsp;
                                    <Ellipsis />
                                </>
                            )}
                        </div>
                        {shown.detail && (
                            <div className="autonav-banner-detail">
                                {shown.detail}
                            </div>
                        )}
                    </div>
                    {isProblem && (
                        <button
                            type="button"
                            className="autonav-banner-close"
                            onClick={() => shownSet(undefined)}
                            aria-label="Dismiss"
                        >
                            <Close aria-hidden />
                        </button>
                    )}
                </motion.div>
            )}
        </AnimatePresence>
    );
};
