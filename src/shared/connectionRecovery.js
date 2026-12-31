/**
 * Pure predicates and factories for operator recovery after a backgrounded page.
 * RobotConnection and initConnectionStateCheck own the side effects.
 */

const DEFAULT_DOWN_TICKS_BEFORE_RECOVER = 4;

/**
 * Collapses overlapping recover() calls onto one in-flight promise so a second
 * rebuild does not start while the first is still joining.
 */
function createSingleFlight() {
    let inFlight;
    return (task) => {
        if (inFlight) return inFlight;
        inFlight = Promise.resolve()
            .then(task)
            .finally(() => {
                inFlight = undefined;
            });
        return inFlight;
    };
}

/** Skip recovery when this tab has yielded the seat or the document is hidden. */
function canAttemptOperatorRecovery({ yielded, hidden }) {
    return !yielded && !hidden;
}

/**
 * Count consecutive visible seconds the link is down. A healthy link or a
 * hidden page does not count. Crossing the threshold (default 4) resets the
 * count and asks the caller to recover.
 */
function advanceRecoveryWatchdog({
    linkUp,
    visible,
    downTicks,
    threshold = DEFAULT_DOWN_TICKS_BEFORE_RECOVER,
}) {
    if (linkUp) return { downTicks: 0, recover: false };
    if (!visible) return { downTicks, recover: false };
    const nextDownTicks = downTicks + 1;
    return nextDownTicks >= threshold
        ? { downTicks: 0, recover: true }
        : { downTicks: nextDownTicks, recover: false };
}

/**
 * Schedule the delayed foreground recover when the page returns from the
 * back-forward cache (persisted) or after a real visibilitychange hide.
 */
function shouldScheduleForegroundRecovery({ persisted, sawHidden }) {
    return persisted || sawHidden;
}

module.exports = {
    DEFAULT_DOWN_TICKS_BEFORE_RECOVER,
    advanceRecoveryWatchdog,
    canAttemptOperatorRecovery,
    createSingleFlight,
    shouldScheduleForegroundRecovery,
};
