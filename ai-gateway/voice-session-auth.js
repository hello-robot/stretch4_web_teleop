/**
 * In-memory operator voice session tokens for LAN teleop.
 *
 * web_teleop_server reports each LAN operator session to server.js
 * (POST /internal/teleop-session), which issues a token bound to that session
 * id. The token is required for GET /openai-realtime/token and for registering
 * the socket.io connection that voice logs come from.
 */
const crypto = require("crypto");

/**
 * If user disconnects voice, but reconnects within TTL timeframe then it
 * will reuse the token and will bypass minting a new token.
 *
 */
const VOICE_SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

/** @type {Map<string, { ownerId: string, expiresAt: number }>} */
const tokensByValue = new Map();

/**
 * @param {string} ownerId the teleop session id the token belongs to
 * @returns {string}
 */
function issueToken(ownerId) {
    const token = crypto.randomBytes(32).toString("hex");
    tokensByValue.set(token, {
        ownerId,
        expiresAt: Date.now() + VOICE_SESSION_TTL_MS,
    });
    return token;
}

/**
 * @param {string} ownerId
 */
function revokeByOwner(ownerId) {
    for (const [token, entry] of tokensByValue.entries()) {
        if (entry.ownerId === ownerId) {
            tokensByValue.delete(token);
        }
    }
}

/**
 * @param {string | undefined} token
 * @param {string | undefined} currentOwnerId the teleop session now driving
 * @returns {boolean}
 */
function validate(token, currentOwnerId) {
    if (!token || !currentOwnerId) {
        return false;
    }
    const entry = tokensByValue.get(token);
    if (!entry) {
        return false;
    }
    if (Date.now() > entry.expiresAt) {
        tokensByValue.delete(token);
        return false;
    }
    return entry.ownerId === currentOwnerId;
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * True for requests from web_teleop_server on the robot itself. It relays
 * minted credentials to cloud operators over their WebRTC data channel, since a page
 * served from Firebase Hosting cannot reach this server.
 *
 * Tunnels such as ngrok also connect from loopback, but they add forwarding
 * headers; any forwarded request is treated as remote.
 *
 * @param {import("express").Request} req
 * @returns {boolean}
 */
function isLocalRobotRequest(req) {
    const address = req.socket?.remoteAddress;
    if (!address || !LOOPBACK_ADDRESSES.has(address)) {
        return false;
    }
    return !req.get("x-forwarded-for") && !req.get("x-forwarded-host") && !req.get("forwarded");
}

module.exports = {
    VOICE_SESSION_TTL_MS,
    issueToken,
    revokeByOwner,
    validate,
    isLocalRobotRequest,
};
