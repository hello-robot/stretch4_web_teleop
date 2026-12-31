/**
 * The operator's connection to the robot.
 *
 * Commands, reliable telemetry and WebRTC signaling travel over one websocket to
 * web_teleop_server on the robot. The cameras, the robot's microphone and
 * superseded telemetry (joint states, odometry, map pose) travel over a WebRTC
 * peer connection the robot offers on that websocket: video and audio need UDP,
 * and stale joint states are better dropped than retransmitted.
 *
 * The protocol is described in stretch4_web_teleop_server/session.py.
 */
import { safelyParseJSON, waitUntil, WebRTCMessage } from "shared/util";
import { createRendezvous } from "shared/signaling/get_rendezvous";
import { OperatorSeatBlock } from "shared/signaling/operatorSeat";
import {
    Rendezvous,
    RobotEndpoint,
    RobotWelcome,
} from "shared/signaling/Rendezvous";
import { createSingleFlight } from "./connectionRecovery";

export const PROTOCOL_VERSION = 1;

/** Waiting on a websocket to open and the robot to welcome it. */
const HELLO_TIMEOUT_MS = 8000;
/** The robot pings every second; this much silence means the link is down. */
const LINK_TIMEOUT_MS = 3500;
/** The answer goes out once ICE gathering finishes, or after this long. */
const ICE_GATHER_TIMEOUT_MS = 3000;
/** Spacing between asks for a fresh peer connection. */
const RENEGOTIATE_INTERVAL_MS = 5000;

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun1.l.google.com:19302" }];

type Attempt = "welcome" | "rejected" | "failed";

export interface RobotConnectionProps {
    onMessage: (message: WebRTCMessage | WebRTCMessage[]) => void;
    /** A video or audio track from the robot: "overhead", "gripper" or "audio". */
    onTrackAdded?: (
        track: MediaStreamTrack,
        stream: MediaStream,
        streamName: string,
    ) => void;
    /** The robot accepted this operator; commands may be sent from now on. */
    onSessionStart?: () => void;
    onOperatorDisplaced?: () => void;
}

export class RobotConnection {
    private rendezvous: Rendezvous;
    private ws?: WebSocket;
    private welcomed = false;
    private lastMessageAt = 0;
    private attempt = 0;
    private pc?: RTCPeerConnection;
    private streamNames: Record<string, string> = {};
    private lastRenegotiation = 0;
    private rejection: OperatorSeatBlock | null = null;
    private runRecovery = createSingleFlight();

    private onMessage: RobotConnectionProps["onMessage"];
    private onTrackAdded?: RobotConnectionProps["onTrackAdded"];
    private onSessionStart?: RobotConnectionProps["onSessionStart"];

    constructor(props: RobotConnectionProps) {
        this.onMessage = props.onMessage;
        this.onTrackAdded = props.onTrackAdded;
        this.onSessionStart = props.onSessionStart;
        this.rendezvous = createRendezvous({
            onGoodbye: () => this.stop(),
            onOperatorDisplaced: props.onOperatorDisplaced,
        });
    }

    configure_signaler(roomName: string | null): Promise<void> {
        return this.rendezvous.configure(roomName);
    }

    requestOperatorTakeover(): void {
        this.rendezvous.requestOperatorTakeover();
    }

    operatorJoinBlock(): OperatorSeatBlock | null {
        return this.rendezvous.operatorJoinBlock() ?? this.rejection;
    }

    /**
     * Take the seat and open a session with the robot.
     *
     * @returns true once the robot has welcomed this operator.
     */
    async addOperatorToRobotRoom(): Promise<boolean> {
        this.rejection = null;
        this.closeSocket();
        const endpoint = await this.rendezvous.join();
        if (!endpoint) return false;
        for (const url of endpoint.urls) {
            const result = await this.openSession(url, endpoint);
            if (result === "welcome") return true;
            if (result === "rejected") return false;
        }
        return false;
    }

    private openSession(url: string, endpoint: RobotEndpoint): Promise<Attempt> {
        const attempt = ++this.attempt;
        return new Promise<Attempt>((resolve) => {
            let settled = false;
            let ws: WebSocket;
            const settle = (result: Attempt) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            try {
                ws = new WebSocket(url);
            } catch (error) {
                console.warn(`Cannot open ${url}:`, error);
                resolve("failed");
                return;
            }
            const timer = setTimeout(() => {
                console.warn(`No answer from ${url}`);
                settle("failed");
                ws.close();
            }, HELLO_TIMEOUT_MS);

            ws.onopen = () => {
                ws.send(
                    JSON.stringify({
                        kind: "hello",
                        protocol: PROTOCOL_VERSION,
                        sessionId: this.rendezvous.sessionId,
                        transport: endpoint.transport,
                        token: endpoint.token,
                    }),
                );
            };
            ws.onmessage = (event) => {
                if (attempt !== this.attempt) {
                    ws.close();
                    return;
                }
                const data = safelyParseJSON(event.data);
                if (!settled) {
                    if (data?.kind === "welcome") {
                        this.ws = ws;
                        this.welcomed = true;
                        this.lastMessageAt = Date.now();
                        console.log(`Connected to ${data.robot} over ${url}`);
                        settle("welcome");
                        this.rendezvous.onWelcome(data as RobotWelcome);
                        this.onSessionStart?.();
                    } else if (data?.kind === "rejected") {
                        console.warn(`Robot refused this operator: ${data.detail}`);
                        if (data.reason === "occupied" || data.reason === "protocol") {
                            this.rejection = "other";
                        }
                        settle("rejected");
                        ws.close();
                    }
                    return;
                }
                if (this.ws === ws) this.onSocketMessage(data);
            };
            ws.onclose = () => {
                settle("failed");
                if (this.ws === ws) this.onSocketClosed();
            };
        });
    }

    private onSocketMessage(data: any) {
        this.lastMessageAt = Date.now();
        if (data === undefined || data === null) return;
        if (Array.isArray(data)) {
            this.onMessage(data);
            return;
        }
        switch (data.kind) {
            case undefined:
                this.onMessage(data);
                return;
            case "ping":
                this.sendControl({ kind: "pong", t: data.t });
                return;
            case "offer":
                void this.acceptOffer(data.sdp, data.streams || {});
                return;
            case "bye":
                console.log(`Robot ended the session: ${data.reason}`);
                this.closeSocket();
                return;
        }
    }

    private onSocketClosed() {
        this.ws = undefined;
        this.welcomed = false;
        this.closePeer();
    }

    // ------------------------------------------------------------- media

    private async acceptOffer(sdp: string, streams: Record<string, string>) {
        this.closePeer();
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        this.pc = pc;
        this.streamNames = streams;

        pc.ontrack = (event) => {
            if (pc !== this.pc) return;
            const mid = event.transceiver?.mid ?? "";
            const name = this.streamNames[mid] ?? event.track.kind;
            const stream = event.streams[0] ?? new MediaStream([event.track]);
            this.onTrackAdded?.(event.track, stream, name);
        };
        pc.ondatachannel = (event) => {
            if (pc !== this.pc) return;
            if (event.channel.label !== "telemetry") {
                console.error("Unknown channel opened:", event.channel.label);
                return;
            }
            event.channel.onmessage = (message) => {
                if (pc !== this.pc) return;
                const data = safelyParseJSON(message.data);
                if (data) this.onMessage(data);
            };
        };
        pc.onconnectionstatechange = () => {
            if (pc !== this.pc) return;
            if (pc.connectionState === "failed") this.renegotiate();
        };

        try {
            await pc.setRemoteDescription({ type: "offer", sdp });
            await pc.setLocalDescription(await pc.createAnswer());
            await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS);
            if (pc !== this.pc || !pc.localDescription) return;
            this.sendControl({ kind: "answer", sdp: pc.localDescription.sdp });
        } catch (error) {
            if (pc === this.pc) console.error("Failed to answer the robot", error);
        }
    }

    /** Ask the robot for a fresh peer connection, at most every few seconds. */
    private renegotiate() {
        const now = Date.now();
        if (now - this.lastRenegotiation < RENEGOTIATE_INTERVAL_MS) return;
        this.lastRenegotiation = now;
        console.warn("Media connection failed; asking the robot for a new one");
        this.sendControl({ kind: "renegotiate" });
    }

    private closePeer() {
        const pc = this.pc;
        this.pc = undefined;
        pc?.close();
    }

    // ------------------------------------------------------------- state

    connectionState(): "connected" | "connecting" | "disconnected" {
        if (this.ws?.readyState === WebSocket.OPEN && this.welcomed) {
            return "connected";
        }
        if (this.ws?.readyState === WebSocket.CONNECTING) return "connecting";
        return "disconnected";
    }

    /** True while the robot is answering: it pings every second. */
    async isConnected(): Promise<boolean> {
        return (
            this.connectionState() === "connected" &&
            Date.now() - this.lastMessageAt < LINK_TIMEOUT_MS
        );
    }

    sendData(obj: WebRTCMessage | WebRTCMessage[]) {
        if (!this.welcomed || this.ws?.readyState !== WebSocket.OPEN) return;
        this.ws.send(JSON.stringify(obj));
    }

    private sendControl(message: object) {
        if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(message));
        }
    }

    /**
     * Rebuild the session after the link dropped, keeping this page's seat.
     *
     * @returns true once the robot answers again.
     */
    recover(): Promise<boolean> {
        return this.runRecovery(async () => {
            if (await this.isConnected()) return true;
            const joined = await Promise.race([
                this.addOperatorToRobotRoom(),
                new Promise<boolean>((resolve) =>
                    setTimeout(() => resolve(false), HELLO_TIMEOUT_MS * 2),
                ),
            ]);
            if (!joined) return false;
            return Boolean(
                await waitUntil(() => this.connectionState() === "connected", 4000),
            );
        });
    }

    /** End the session and give up the seat. */
    hangup() {
        this.sendControl({ kind: "bye" });
        this.stop();
        this.rendezvous.leave();
    }

    /** Close the connections, keeping the seat. */
    stop() {
        this.closeSocket();
        this.closePeer();
    }

    private closeSocket() {
        const ws = this.ws;
        this.ws = undefined;
        this.welcomed = false;
        this.attempt += 1;
        if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    }
}

/** Resolve once `pc` has gathered its ICE candidates, or after `timeoutMs`. */
function waitForIceGathering(
    pc: RTCPeerConnection,
    timeoutMs: number,
): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(done, timeoutMs);
        function done() {
            clearTimeout(timer);
            pc.removeEventListener("icegatheringstatechange", check);
            resolve();
        }
        function check() {
            if (pc.iceGatheringState === "complete") done();
        }
        pc.addEventListener("icegatheringstatechange", check);
    });
}
