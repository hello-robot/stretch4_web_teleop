import { useEffect, useState } from "react";
import { loginHandler } from "./index";
import { normalizeStatus, RobotRecord } from "./robotModel";
import { RobotPower, robotPower } from "./robotPower";

const read = (robot: RobotRecord): RobotPower =>
    robotPower(
        robot.power,
        normalizeStatus(robot.status) !== "offline",
        loginHandler.serverNow(),
        robot.last_updated
    );

/**
 * Power state of one robot, kept current between database updates.
 *
 * A robot that loses power just stops writing, so its heartbeat running out
 * has to be noticed here. The card re-renders only when the answer changes.
 */
export const useRobotPower = (robot: RobotRecord): RobotPower => {
    const [, refresh] = useState(0);
    const power = read(robot);
    const shown = JSON.stringify(power);

    useEffect(() => {
        if (!robot.power) return;
        const timer = window.setInterval(() => {
            if (JSON.stringify(read(robot)) !== shown) refresh((n) => n + 1);
        }, 1000);
        return () => window.clearInterval(timer);
    }, [robot, shown]);

    return power;
};
