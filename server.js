var fs = require("fs");
const { isEnabled } = require("./feature-flags");

const crypto = require("crypto");
const { initVoiceInteractionLogger, setClipSession } = require("./voiceInteractionLogger");

require("dotenv").config();

var options = {
    key: fs.readFileSync(`certificates/${process.env.keyfile}`),
    cert: fs.readFileSync(`certificates/${process.env.certfile}`),
};

const socket = require("socket.io");
var express = require("express");
var app = express();
app.all("*", ensureSecure); // at top of routing calls

function ensureSecure(req, res, next) {
    if (!req.secure) {
        // handle port numbers if you need non defaults
        console.log("redirecting insecure request");
        return res.redirect("https://" + req.hostname + req.url);
        // res.redirect(`https://${req.hostname}${process.env.NGROK_URL}`);
    }

    return next();
}

var server = require("http").Server(app);
var secure_server = require("https").Server(options, app);
const io = socket(secure_server, {
    allowEIO3: true,
    // engine.io destroys upgrade requests it does not own after a second. The
    // /teleop websocket below is not its own.
    destroyUpgrade: false,
});
app.enable("trust proxy");
app.set("port", 443);
server.listen(80);
secure_server.listen(443);

var path = require("path");

app.listen(process.env.port);

io.on("connect_error", (err) => {
    console.log(`connect_error due to ${err.message}`);
});

const net = require("net");

// The operator websocket lives in web_teleop_server (Python, started by the ROS
// launch). It listens on loopback only; this forwards wss://<host>/teleop to it,
// so the page and its websocket share one origin, one port and one certificate.
const TELEOP_WS_HOST = process.env.WEB_TELEOP_WS_HOST || "127.0.0.1";
const TELEOP_WS_PORT = Number(process.env.WEB_TELEOP_WS_PORT || 8765);
const TELEOP_PATH = "/teleop";

// The LAN operator session web_teleop_server reported, for voice credentials and
// voice logs. Cloud operators get credentials relayed by web_teleop_server instead.
let teleopSessionId = undefined;
let oper_sock = undefined; // the socket.io socket that registered for that session
let status = "offline"; // ["online", "offline", "occupied"], for the local lobby

// @flag voice_control_interface
// Read once: the OpenAI Realtime routes are registered here at startup, so the
// socket handlers below must agree with the decision made at this point.
const isVoiceControlEnabled = isEnabled("voice_control_interface");
/** Set only when SVC is enabled; guard every use with isVoiceControlEnabled. */
let voiceSessionAuth;

// @flag voice_input_recording
// Read once, same rationale as isVoiceControlEnabled. Gates only the
// operator's Opus (mp3-style) audio-snippet clip session — voice JSONL
// logging always runs whenever SVC is enabled.
const isVoiceInputRecordingEnabled =
    isVoiceControlEnabled && isEnabled("voice_input_recording");

if (isVoiceControlEnabled) {
    // Required lazily so the OpenAI Realtime client and the voice session
    // token store never load when the flag is off.
    const {
        registerOpenAiRealtimeRoutes,
    } = require("./ai-gateway/openai-realtime-api");
    voiceSessionAuth = require("./ai-gateway/voice-session-auth");

    if (!process.env.OPENAI_API_KEY) {
        console.warn(
            "SVC is enabled but OPENAI_API_KEY is unset in .env; voice session tokens will fail to mint."
        );
    }

    /**
     * Validate the voice session token.
     *
     * Only the LAN operator web_teleop_server has reported may mint, except for
     * web_teleop_server itself on loopback, which mints on behalf of cloud
     * operators and relays the credential over their data channel.
     */
    const validateVoiceSession = (req) =>
        voiceSessionAuth.validate(
            req.get("X-Voice-Session-Token"),
            teleopSessionId,
        ) || voiceSessionAuth.isLocalRobotRequest(req);

    registerOpenAiRealtimeRoutes(app, {
        validateVoiceSession,
    });

    initVoiceInteractionLogger(app, io, {
        getOperatorSocketId: () => oper_sock,
        validateVoiceSession,
    });
}

function beginOperatorClipSession() {
    if (!isVoiceInputRecordingEnabled) {
        return;
    }
    setClipSession(crypto.randomBytes(16).toString("hex"));
}

function endOperatorClipSession() {
    if (!isVoiceControlEnabled) {
        return;
    }
    setClipSession(null);
}

// "Is the cloud door open" is read from the canonical HOSTING_MODE ("local" or
// "firebase"), shared across launch_interface.sh, start_web_server.sh and
// web_teleop_server.
const HOSTING_MODE = process.env.HOSTING_MODE || "local";
const localDistDir = path.join(__dirname, "dist");
const firebaseDistDir = path.join(__dirname, "dist-firebase");
const reloadDistDirs =
    HOSTING_MODE === "firebase"
        ? [localDistDir, firebaseDistDir]
        : [localDistDir];
function cacheHashedVideo(res, filePath) {
    if (filePath.endsWith(".mp4")) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
}

// One meaning per URL, in both modes:
//   /local/operator/  always the LAN bundle, driving over wss://<host>/teleop
//   /operator/        always the cloud bundle -- a visible redirect to the LAN
//                     door when no cloud door was opened
//   /teleop           the operator websocket, forwarded to web_teleop_server
//
// The redirect is registered before the static mounts so it wins over them, and
// it is a redirect rather than a 404 because the address bar then shows which
// door the operator actually landed in. Serving a different bundle under one
// unchanged URL is what previously made it possible to believe you were testing
// the cloud while driving over the LAN.
if (HOSTING_MODE !== "firebase") {
    app.get(/^\/operator(\/.*)?$/, (req, res) => {
        res.redirect(302, "/local/operator/");
    });
}
app.use("/local/", express.static(localDistDir, { setHeaders: cacheHashedVideo }));
// The localstorage bundle is built with publicPath /local/, so its assets
// resolve through the mount above no matter which path served the HTML. That is
// what lets local mode serve the home page from the root mount too.
app.use(
    "/",
    express.static(
        HOSTING_MODE === "firebase" ? firebaseDistDir : localDistDir,
        {
            setHeaders: cacheHashedVideo,
        },
    ),
);

// Webpack watch rewrites dist/. Tell open home/operator tabs to reload.
const reloadClients = new Set();
app.get("/dev-reload", (req, res) => {
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
    res.write("\n");
    reloadClients.add(res);
    req.on("close", () => reloadClients.delete(res));
});

let reloadTimer = null;
function notifyReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
        for (const client of reloadClients) {
            client.write("data: reload\n\n");
        }
    }, 800);
}

const watchedDistDirs = new Set();
let watchRetryTimer = null;
function scheduleWatchRetry() {
    if (watchRetryTimer) return;
    watchRetryTimer = setTimeout(() => {
        watchRetryTimer = null;
        watchDist();
    }, 500);
}

function watchDist() {
    let waiting = false;
    for (const dir of reloadDistDirs) {
        if (watchedDistDirs.has(dir)) continue;
        if (!fs.existsSync(dir)) {
            waiting = true;
            continue;
        }
        try {
            const watcher = fs.watch(
                dir,
                { recursive: true },
                (_event, filename) => {
                    if (!filename || String(filename).endsWith(".map")) return;
                    notifyReload();
                },
            );
            watcher.on("error", (error) => {
                console.warn("Bundle watcher restarting:", error.message);
                watcher.close();
                watchedDistDirs.delete(dir);
                scheduleWatchRetry();
            });
            watchedDistDirs.add(dir);
        } catch (error) {
            console.warn("Bundle watcher waiting:", error.message);
            waiting = true;
        }
    }
    if (waiting) scheduleWatchRetry();
}
watchDist();

app.use(express.json({ limit: "16kb" }));

/**
 * web_teleop_server reports LAN operator sessions here, over loopback only, so
 * voice credentials and voice logs are tied to the operator who is driving.
 *
 * Body: { sessionId: string, active: boolean }. Replies with a voice session
 * token for an active session when voice control is enabled.
 */
app.post("/internal/teleop-session", (req, res) => {
    if (!voiceSessionAuthIsLocal(req)) {
        res.status(403).end();
        return;
    }
    const { sessionId, active } = req.body || {};
    if (typeof sessionId !== "string" || sessionId.length === 0) {
        res.status(400).json({ error: "sessionId required" });
        return;
    }
    if (active) {
        if (teleopSessionId && teleopSessionId !== sessionId) endTeleopSession();
        teleopSessionId = sessionId;
        if (!isVoiceControlEnabled) {
            res.json({});
            return;
        }
        beginOperatorClipSession();
        res.json({
            voiceSessionToken: voiceSessionAuth.issueToken(sessionId),
        });
        return;
    }
    if (teleopSessionId === sessionId) endTeleopSession();
    res.json({});
});

function voiceSessionAuthIsLocal(req) {
    // Same loopback test the voice routes use, without requiring the flag.
    const address = req.socket?.remoteAddress;
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)) return false;
    return !req.get("x-forwarded-for") && !req.get("x-forwarded-host") && !req.get("forwarded");
}

function endTeleopSession() {
    if (isVoiceControlEnabled && teleopSessionId) {
        voiceSessionAuth.revokeByOwner(teleopSessionId);
        endOperatorClipSession();
    }
    teleopSessionId = undefined;
    oper_sock = undefined;
}

/**
 * Forward wss://<host>/teleop to web_teleop_server, byte for byte. TLS ends
 * here; the hop to web_teleop_server is plain websocket on loopback.
 */
secure_server.on("upgrade", (req, clientSocket, head) => {
    const pathname = (req.url || "").split("?")[0];
    if (pathname !== TELEOP_PATH) return; // socket.io handles its own upgrades
    const upstream = net.connect(TELEOP_WS_PORT, TELEOP_WS_HOST, () => {
        upstream.setNoDelay(true);
        clientSocket.setNoDelay(true);
        // Keep what a tunnel (e.g. ngrok) says about the operator, and add who
        // connected here: web_teleop_server offers STUN candidates only to
        // operators who are not on the robot's own networks.
        const forwarded = req.headers["x-forwarded-for"];
        const headers = Object.entries(req.headers)
            .filter(([name]) => name.toLowerCase() !== "x-forwarded-for")
            .map(([name, value]) => `${name}: ${value}`);
        headers.push(
            `X-Forwarded-For: ${forwarded ? `${forwarded}, ` : ""}${req.socket.remoteAddress}`,
        );
        upstream.write(
            `${req.method} ${req.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`,
        );
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
    });
    const close = () => {
        upstream.destroy();
        clientSocket.destroy();
    };
    upstream.on("error", (error) => {
        console.warn(`teleop websocket: web_teleop_server unreachable: ${error.message}`);
        if (!clientSocket.destroyed) {
            clientSocket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        }
        close();
    });
    clientSocket.on("error", close);
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
});

// The local lobby shows whether the robot is up and whether someone is driving.
// web_teleop_server knows both; ask it.
function pollTeleopStatus() {
    const req = require("http").get(
        {
            host: TELEOP_WS_HOST,
            port: TELEOP_WS_PORT,
            path: "/healthz",
            timeout: 1500,
        },
        (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => {
                let next = "offline";
                try {
                    const health = JSON.parse(body);
                    next = health.session ? "occupied" : "online";
                } catch (error) {
                    next = "offline";
                }
                setStatus(next);
            });
        },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => setStatus("offline"));
}

function setStatus(next) {
    if (next === status) return;
    status = next;
    updateRooms();
}
setInterval(pollTeleopStatus, 2000);
pollTeleopStatus();

function updateRooms() {
    io.emit("update_rooms", {
        robot_id: {
            name: process.env.HELLO_FLEET_ID,
            status: status,
        },
    });
}

io.on("connection", function (socket) {
    socket.on("list_rooms", () => {
        updateRooms();
    });

    // @flag voice_control_interface
    // The LAN operator's page registers the socket its voice logs and clips
    // come from, with the voice session token web_teleop_server handed it.
    socket.on("register_operator", (token, callback) => {
        const ok =
            isVoiceControlEnabled &&
            Boolean(teleopSessionId) &&
            voiceSessionAuth.validate(token, teleopSessionId);
        if (ok) oper_sock = socket.id;
        if (typeof callback === "function") callback({ success: ok });
    });

    socket.on("disconnect", () => {
        if (socket.id === oper_sock) oper_sock = undefined;
    });
});
