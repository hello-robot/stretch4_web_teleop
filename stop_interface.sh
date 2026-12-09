#!/bin/bash
# Usage: ./stop_interface.sh
#
# Tear down a running web teleop stack: the ROS screens, the middleware,
# PM2 processes, orphan browser processes, and Playwright lock files. Safe to
# run when nothing is up, and safe to run as an unprivileged user -- the daemon
# reaches this through start_ros2.sh.

# 1. Interrupt ROS & Zenoh screen sessions
screen -S "web_teleop_ros" -X stuff '^C' 2>/dev/null || true
screen -S "rmw_zenohd" -X stuff '^C' 2>/dev/null || true
sleep 2

# 2. Gracefully stop PM2 applications so Playwright browser.close() hooks run
if command -v pm2 &>/dev/null; then
	pm2 stop all 2>/dev/null || true
	sleep 2
	pm2 delete all 2>/dev/null || true
fi

# 3. Terminate any orphan launch or browser processes that bypassed SIGTERM
pkill -u "$USER" -f web_interface.launch.py 2>/dev/null || true
pkill -u "$USER" -f "ms-playwright/firefox" 2>/dev/null || true

# 4. Clean up dangling Playwright lock symlinks left behind by crashes
for lock in "$HOME/.cache/ms-playwright/firefox-"*/firefox/lock; do
	if [ -L "$lock" ] && [ ! -e "$lock" ]; then
		rm -f "$lock"
	fi
done

exit 0


