import React, { useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import drinkLockIllustration from "operator/icons/DrinkLockIllustration.png";
import "operator/css/DrinkLockBanner.css";

const DISMISSAL_KEY = "stretch.teleop.drinkLockBanner.dismissed";

function wasDismissedPermanently(): boolean {
    try {
        return window.localStorage.getItem(DISMISSAL_KEY) === "true";
    } catch {
        return false;
    }
}

export function DrinkLockBanner({ isDrinkLocked }: { isDrinkLocked: boolean }) {
    const [isOptedOut, isOptedOutSet] = useState(wasDismissedPermanently);
    const [isDismissed, isDismissedSet] = useState(false);
    // Stay "present" through the exit animation so the gripper PIP waits until
    // the banner is fully gone before it fades back in.
    const [isPresent, isPresentSet] = useState(false);
    const [illustrationStatus, illustrationStatusSet] = useState<
        "loading" | "ready" | "unavailable"
    >("loading");
    const illustrationRef = useRef<HTMLImageElement>(null);

    useEffect(() => {
        const image = illustrationRef.current;
        if (!image) return;

        let cancelled = false;
        // Decode the same element that will be painted during each activation.
        image.decode().then(
            () => {
                if (!cancelled) illustrationStatusSet("ready");
            },
            () => {
                if (!cancelled) illustrationStatusSet("unavailable");
            },
        );
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (!isDrinkLocked) isDismissedSet(false);
    }, [isDrinkLocked]);

    const optOut = () => {
        isOptedOutSet(true);
        try {
            window.localStorage.setItem(DISMISSAL_KEY, "true");
        } catch {
            // Keep the opt-out for this page if storage is unavailable.
        }
    };

    const isVisible =
        isDrinkLocked && !isDismissed && !isOptedOut && illustrationStatus !== "loading";
    useEffect(() => {
        if (isVisible) isPresentSet(true);
    }, [isVisible]);
    const reduceMotion = useReducedMotion();
    const hidden = reduceMotion
        ? { opacity: 0 }
        : { opacity: 0, y: -6, filter: "blur(8px)" };

    return (
        <motion.section
            className={`drink-lock-banner${isPresent ? " is-present" : ""}`}
            aria-labelledby="drink-lock-banner-heading"
            aria-hidden={!isVisible}
            onAnimationComplete={() => {
                if (!isVisible) isPresentSet(false);
            }}
            initial={{ ...hidden, visibility: "hidden" }}
            animate={
                isVisible
                    ? {
                          visibility: "visible",
                          opacity: 1,
                          y: 0,
                          filter: "blur(0px)",
                          transition: {
                              duration: reduceMotion ? 0.12 : 0.24,
                              delay: reduceMotion ? 0 : 0.12,
                              ease: "easeOut",
                          },
                          transitionEnd: { filter: "none" },
                      }
                    : { ...hidden, transitionEnd: { visibility: "hidden" } }
            }
            transition={{ duration: reduceMotion ? 0.12 : 0.24, ease: "easeOut" }}
        >
            <div className="drink-lock-banner-card">
                <div className="drink-lock-banner-content">
                    <img
                        ref={illustrationRef}
                        className="drink-lock-banner-illustration"
                        src={drinkLockIllustration}
                        width={1024}
                        height={576}
                        hidden={illustrationStatus === "unavailable"}
                        alt=""
                    />
                    <div className="drink-lock-banner-copy">
                        <h2 id="drink-lock-banner-heading">
                            <span className="drink-lock-banner-title-line">
                                “How does <span>DrinkLock</span>
                            </span>
                            <br />
                            work?”
                        </h2>
                        <ul>
                            <li>All wrist movements are locked.</li>
                            <li>
                                Arm free to extend<span>/</span><wbr />retract and
                                lift<span>/</span>lower.
                            </li>
                        </ul>
                    </div>
                </div>
                <button
                    type="button"
                    tabIndex={isVisible ? undefined : -1}
                    onClick={isVisible ? () => isDismissedSet(true) : undefined}
                >
                    <span>Got it.</span>
                </button>
            </div>
            <button
                type="button"
                tabIndex={isVisible ? undefined : -1}
                onClick={isVisible ? optOut : undefined}
            >
                Don’t show again
            </button>
        </motion.section>
    );
}
