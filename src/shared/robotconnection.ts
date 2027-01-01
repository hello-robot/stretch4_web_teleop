/**
 * The operator's connection to the robot.
 *
 * Every session runs over one WebRTC peer connection with the robot:
 * - a "messages" data channel (ordered, reliable): welcome, commands, reliable
 *   telemetry, pings;
 * - a "telemetry" data channel (unordered, no retransmits): joint states,
 *   odometry and map pose, which the next message supersedes;
 * - the cameras and the robot's microphone.
 *
 * Only how that peer connection is set up depends on the door:
 * - LAN operators: a websocket to web_teleop_server on the page's own origin
 *   admits them and carries the offer and answer. Closing it ends the session.
 * - Cloud operators: the offer and answer go through the robot's Firebase room,
 *   so the operator never has to open a connection to the robot; WebRTC finds
 *   the way through NAT.
 *
 * The protocol is described in stretch4_web_teleop_server/session.py.
 */
import { safelyParseJSON, waitUntil, WebRTCMessage } from "shared/util";
import { createRendezvous } from "shared/signaling/get_rendezvous";
import { OperatorSeatBlock } from "shared/signaling/operatorSeat";
import {
    CloudSignaling,
    Rendezvous,
    RobotWelcome,
} from "shared/signaling/Rendezvous";
import { createSingleFlight } from "./connectionRecovery";

export const PROTOCOL_VERSION = 2;

/** From opening a LAN websocket to the welcome on "messages". */
const LAN_CONNECT_TIMEOUT_MS = 15000;
/** A fresh cloud seat gets an offer by itself; past this, ask for one. */
const CLOUD_OFFER_WAIT_MS = 10000;
/** Waiting on a cloud peer connection, from asking for it to the welcome. */
const CLOUD_CONNECT_TIMEOUT_MS = 20000;
/** The robot pings every second; this much silence means the link is down. */
const LINK_TIMEOUT_MS = 3500;
/** The answer goes out once ICE gathering finishes, or after this long. */
const ICE_GATHER_TIMEOUT_MS = 3000;
/** Spacing between asks for a fresh peer connection. */
const RENEGOTIATE_INTERVAL_MS = 5000;

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun1.l.google.com:19302" }];

type Attempt = "welcome" | "rejected" | "failed";

/** How the offer/answer exchange reaches the robot: LAN websocket or Firebase room. */
interface Signals {
    answer(offerId: string, sdp: string): void;
    renegotiate(): void;
}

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
    private cloud: CloudSignaling | null;
    /** LAN only: the websocket carrying this session's signaling. */
    private ws?: WebSocket;
    /** The open "messages" channel the robot has welcomed this operator on. */
    private channel?: RTCDataChannel;
    private welcomed = false;
    private lastMessageAt = 0;
    private attempt = 0;
    private pc?: RTCPeerConnection;
    private streamNames: Record<string, string> = {};
    private lastRenegotiation = 0;
    private rejection: OperatorSeatBlock | null = null;
    private welcomeWaiters = new Set<(result: Attempt) => void>();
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
        this.cloud = this.rendezvous.signaling();
        this.cloud?.onOffer((offer) => {
            void this.acceptOffer(offer.offerId, offer.sdp, offer.streams);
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
        this.closeSession();
        const endpoint = await this.rendezvous.join();
        if (!endpoint) return false;
        if (endpoint.transport === "firebase") return this.joinCloud();
        for (const url of endpoint.urls) {
            const result = await this.openSocket(url);
            if (result === "welcome") return true;
            if (result === "rejected") return false;
        }
        return false;
    }

    /** Cloud: wait for the robot's offer and the welcome on "messages". */
    private async joinCloud(): Promise<boolean> {
        // Taking a fresh seat makes the robot offer by itself. A seat this page
        // already held, or one whose session the robot has closed, needs asking.
        if ((await this.waitForWelcome(CLOUD_OFFER_WAIT_MS)) === "welcome") {
            return true;
        }
        this.cloud?.renegotiate();
        return (
            (await this.waitForWelcome(CLOUD_CONNECT_TIMEOUT_MS)) === "welcome"
        );
    }

    /** LAN: open the signaling websocket, say hello, and wait for the welcome. */
    private openSocket(url: string): Promise<Attempt> {
        const attempt = ++this.attempt;
        let ws: WebSocket;
        try {
            ws = new WebSocket(url);
        } catch (error) {
            console.warn(`Cannot open ${url}:`, error);
            return Promise.resolve("failed");
        }
        this.ws = ws;
        ws.onopen = () => {
            ws.send(
                JSON.stringify({
                    kind: "hello",
                    protocol: PROTOCOL_VERSION,
                    sessionId: this.rendezvous.sessionId,
                    transport: "local",
                }),
            );
        };
        ws.onmessage = (event) => {
            if (attempt !== this.attempt || this.ws !== ws) {
                ws.close();
                return;
            }
            const data = safelyParseJSON(event.data);
            switch (data?.kind) {
                case "rejected":
                    console.warn(`Robot refused this operator: ${data.detail}`);
                    if (data.reason === "occupied" || data.reason === "protocol") {
                        this.rejection = "other";
                    }
                    this.settleWelcome("rejected");
                    ws.close();
                    return;
                case "offer":
                    void this.acceptOffer(data.offerId, data.sdp, data.streams || {});
                    return;
                case "bye":
                    console.log(`Robot ended the session: ${data.reason}`);
                    this.closeSession();
                    return;
            }
        };
        ws.onclose = () => {
            // The websocket is the LAN session: without it the robot has ended it.
            if (this.ws === ws) this.closeSession();
        };
        return this.waitForWelcome(LAN_CONNECT_TIMEOUT_MS).then((result) => {
            if (result !== "welcome" && this.ws === ws) this.closeSession();
            return result;
        });
    }

    /** The offer/answer path for this session. */
    private signals(): Signals | null {
        if (this.cloud) return this.cloud;
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return null;
        return {
            answer: (offerId, sdp) =>
                ws.send(JSON.stringify({ kind: "answer", sdp, offerId })),
            renegotiate: () => ws.send(JSON.stringify({ kind: "renegotiate" })),
        };
    }

    /** Resolves when the robot welcomes or rejects this operator, or after `ms`. */
    private waitForWelcome(ms: number): Promise<Attempt> {
        if (this.welcomed && this.channel?.readyState === "open") {
            return Promise.resolve("welcome");
        }
        return new Promise<Attempt>((resolve) => {
            const waiter = (result: Attempt) => {
                clearTimeout(timer);
                this.welcomeWaiters.delete(waiter);
                resolve(result);
            };
            const timer = setTimeout(() => waiter("failed"), ms);
            this.welcomeWaiters.add(waiter);
        });
    }

    private settleWelcome(result: Attempt) {
        [...this.welcomeWaiters].forEach((waiter) => waiter(result));
    }

    /** A message on a "messages" channel. */
    private onChannelMessage(channel: RTCDataChannel, data: any) {
        if (data === undefined || data === null) return;
        if (!this.welcomed || this.channel !== channel) {
            if (data.kind === "welcome") {
                this.channel = channel;
                this.welcomed = true;
                this.lastMessageAt = Date.now();
                console.log(`Connected to ${data.robot}`);
                this.rendezvous.onWelcome(data as RobotWelcome);
                this.settleWelcome("welcome");
                this.onSessionStart?.();
            }
            return;
        }
        this.lastMessageAt = Date.now();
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
            case "bye":
                console.log(`Robot ended the session: ${data.reason}`);
                this.closeSession();
                return;
        }
    }

    private onChannelClosed(channel: RTCDataChannel) {
        if (this.channel !== channel) return;
        this.channel = undefined;
        this.welcomed = false;
    }

    // ------------------------------------------------------------- media

    private async acceptOffer(
        offerId: string,
        sdp: string,
        streams: Record<string, string>,
    ) {
        this.closePeer();
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        this.pc = pc;
        this.streamNames = streams;

        pc.ontrack = (event) => {
            if (pc !== this.pc) return;
            lowerLatency(event.receiver);
            const mid = event.transceiver?.mid ?? "";
            const name = this.streamNames[mid] ?? event.track.kind;
            // A stream of its own per track: robots that put every track in one stream
            // would otherwise show the same camera in every <video>.
            const stream = new MediaStream([event.track]);
            this.onTrackAdded?.(event.track, stream, name);
        };
        pc.ondatachannel = (event) => {
            if (pc !== this.pc) return;
            const channel = event.channel;
            if (channel.label === "telemetry") {
                channel.onmessage = (message) => {
                    if (pc !== this.pc) return;
                    const data = safelyParseJSON(message.data);
                    if (data) this.onMessage(data);
                };
            } else if (channel.label === "messages") {
                channel.onmessage = (message) => {
                    if (pc !== this.pc) return;
                    this.onChannelMessage(channel, safelyParseJSON(message.data));
                };
                channel.onclose = () => this.onChannelClosed(channel);
            } else {
                console.error("Unknown channel opened:", channel.label);
            }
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
            this.signals()?.answer(offerId, pc.localDescription.sdp);
        } catch (error) {
            if (pc === this.pc) console.error("Failed to answer the robot", error);
        }
    }

    /** Ask the robot for a fresh peer connection, at most every few seconds. */
    private renegotiate() {
        const now = Date.now();
        if (now - this.lastRenegotiation < RENEGOTIATE_INTERVAL_MS) return;
        this.lastRenegotiation = now;
        console.warn("Peer connection failed; asking the robot for a new one");
        this.signals()?.renegotiate();
    }

    private closePeer() {
        const pc = this.pc;
        this.pc = undefined;
        this.channel = undefined;
        this.welcomed = false;
        pc?.close();
    }

    // ------------------------------------------------------------- state

    connectionState(): "connected" | "disconnected" {
        return this.welcomed && this.channel?.readyState === "open"
            ? "connected"
            : "disconnected";
    }

    /** True while the robot is answering: it pings every second. */
    async isConnected(): Promise<boolean> {
        return (
            this.connectionState() === "connected" &&
            Date.now() - this.lastMessageAt < LINK_TIMEOUT_MS
        );
    }

    sendData(obj: WebRTCMessage | WebRTCMessage[]) {
        if (this.connectionState() !== "connected") return;
        this.channel!.send(JSON.stringify(obj));
    }

    private sendControl(message: object) {
        if (this.channel?.readyState === "open") {
            this.channel.send(JSON.stringify(message));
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
            const signals = this.signals();
            const holdsSession = this.cloud
                ? this.cloud.holdsSeat()
                : Boolean(signals);
            if (signals && holdsSession) {
                // The session is still ours: a new peer connection is all it takes.
                this.closePeer();
                this.lastRenegotiation = Date.now();
                signals.renegotiate();
                const timeout = this.cloud
                    ? CLOUD_CONNECT_TIMEOUT_MS
                    : LAN_CONNECT_TIMEOUT_MS;
                if ((await this.waitForWelcome(timeout)) === "welcome") return true;
            }
            const joined = await Promise.race([
                this.addOperatorToRobotRoom(),
                new Promise<boolean>((resolve) =>
                    setTimeout(
                        () => resolve(false),
                        CLOUD_OFFER_WAIT_MS + CLOUD_CONNECT_TIMEOUT_MS,
                    ),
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
        const bye = JSON.stringify({ kind: "bye" });
        this.sendControl({ kind: "bye" });
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(bye);
        this.stop();
        this.rendezvous.leave();
    }

    /** Close the connections, keeping the seat. */
    stop() {
        this.closeSession();
    }

    private closeSession() {
        this.attempt += 1;
        const ws = this.ws;
        this.ws = undefined;
        if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
        this.closePeer();
    }
}

/**
 * Ask the browser to hold as little video and audio as it can before playing
 * it. Teleop wants the newest frame, not the smoothest playback.
 */
function lowerLatency(receiver: RTCRtpReceiver) {
    // jitterBufferTarget is the standard; playoutDelayHint is Chrome's older name.
    const r = receiver as unknown as Record<string, unknown>;
    try {
        if ("jitterBufferTarget" in r) r.jitterBufferTarget = 0;
        else if ("playoutDelayHint" in r) r.playoutDelayHint = 0;
    } catch (error) {
        console.debug("Cannot lower the jitter buffer:", error);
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
