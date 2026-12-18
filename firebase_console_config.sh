#!/bin/bash
set -e

# Define color variables
RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[0;33m'
NC='\033[0m' # No Color (Reset)

INSTALL=false
REFRESH=false
DEPLOY=false

# Parse arguments
while [[ "$#" -gt 0 ]]; do
	case $1 in
	--install) INSTALL=true ;;
	--refresh) REFRESH=true ;;
	--deploy) DEPLOY=true ;;
	*)
		echo "Unknown parameter passed: $1"
		exit 1
		;;
	esac
	shift
done

# If no flags are passed, show usage
if [ "$INSTALL" = false ] && [ "$REFRESH" = false ] && [ "$DEPLOY" = false ]; then
	echo -e "${YELLOW}Usage: $0 [--install] [--refresh] [--deploy]${NC}"
	echo "  --install   Creates and starts the background daemon service"
	echo "  --refresh   Restarts any background processes"
	echo "  --deploy    Compiles the production assets and deploys to Firebase"
	exit 1
fi

echo "######################################################"
echo -e "${BLUE}STRETCH WEB TELEOP DASHBOARD UTILITY${NC}"
echo "######################################################"
echo ""

if [ "$INSTALL" = true ]; then
	echo -e "${BLUE}--- Installing and starting the background daemon ---${NC}"
	if [ -f "./scripts/install_daemon.sh" ]; then
		sudo ./scripts/install_daemon.sh
	else
		echo -e "${RED}ERROR:${NC} ./scripts/install_daemon.sh not found. Ensure you are in the project root."
		exit 1
	fi
	echo ""
fi

if [ "$REFRESH" = true ]; then
	echo -e "${BLUE}--- Refreshing background processes ---${NC}"
	if [ -f "/etc/systemd/system/stretch-web-teleop-daemon.service" ] && [ -f "./scripts/firebaseGuardrails.js" ]; then
		if ! node ./scripts/firebaseGuardrails.js check-daemon-unit \
			--unit "/etc/systemd/system/stretch-web-teleop-daemon.service" \
			--user "$(whoami)" \
			--workdir "$(pwd)"; then
			echo -e "${YELLOW}Warning: Re-run 'sudo ./scripts/install_daemon.sh' from this checkout to switch daemon ownership.${NC}" >&2
		fi
	fi
	echo "Clearing all running PM2 web server and browser processes..."
	pm2 stop all 2>/dev/null || true
	pm2 delete all 2>/dev/null || true

	echo "Restarting the background systemd daemon..."
	# Attempt to restart the systemd service. If it fails, fallback to pkill.
	if sudo systemctl restart stretch-web-teleop-daemon.service 2>/dev/null; then
		echo -e "${GREEN}✓ stretch-web-teleop-daemon.service restarted.${NC}"
	else
		echo -e "${YELLOW}Warning: Could not restart service via systemctl. Attempting pkill fallback...${NC}"
		pkill -f stretch_firebase_daemon.js || true
	fi

	echo -e "${GREEN}✓ Background processes refreshed!${NC}"
	echo -e "The robot status has been reset to: ${YELLOW}standby${NC}"
	echo ""
fi

if [ "$DEPLOY" = true ]; then
	echo -e "${BLUE}--- Deploying to Firebase ---${NC}"
	# 1. Resolve the Firebase project from .env, the single place it is entered,
	#    and regenerate .firebaserc so the CLI resolves the same one.
	if [ ! -f ".env" ]; then
		echo -e "${RED}ERROR:${NC} .env not found. Ensure you are in the project root."
		exit 1
	fi

	PROJECT_ID=$(grep -m1 '^PUBLIC_FIREBASE_PROJECT_ID=' .env | cut -d= -f2- | tr -d '\r"')
	if [ -z "$PROJECT_ID" ]; then
		echo -e "${RED}ERROR:${NC} PUBLIC_FIREBASE_PROJECT_ID is not set in .env"
		exit 1
	fi

	node scripts/syncFirebaseRc.js || exit 1

	HOSTED_URL="${PROJECT_ID}.web.app"
	echo -e "Resolved Firebase Project ID: ${GREEN}${PROJECT_ID}${NC}"
	echo -e "Resolved Firebase Hosted URL:  ${GREEN}https://${HOSTED_URL}${NC}"
	echo ""

	# 2. Assemble and publish the release via deployHosting.js
	echo -e "${BLUE}Assembling and deploying to Firebase Hosting...${NC}"
	npm run deploy:hosting
	echo -e "${GREEN}✓ Deployment successful!${NC}"
	echo ""

	echo "######################################################"
	echo -e "${GREEN}SUCCESS! DASHBOARD DEPLOYED!${NC}"
	echo -e "To start the session, go to your dashboard:"
	echo -e "  ${BLUE}https://${HOSTED_URL}/${NC}"
	echo -e "And click ${GREEN}Start Interface${NC} to spin up ROS and the client browser!"
	echo "######################################################"
	echo ""
fi
