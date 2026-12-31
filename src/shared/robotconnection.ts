/**
 * The operator's connection to the robot.
 *
 * The session (welcome, commands, reliable telemetry, pings) runs over one link:
 *
 * - LAN operators: a websocket to web_teleop_server on the page's own origin,
 *   which also carries the WebRTC offer and answer.
 * - Cloud operators: a WebRTC data channel named "messages". The offer and the
 *   answer go through the robot's Firebase room, so the operator never has to
 *   open a connection to the robot; WebRTC finds the way through NAT.
 *
 * Either way the robot also sends the cameras, its microphone and superseded
 * telemetry (joint states, odometry, map pose) over WebRTC: video and audio need
 * UDP, and stale joint states are better dropped than retransmitted.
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

export const PROTOCOL_VERSION = 1;

/** Waiting on a websocket to open and the robot to welcome it. */
const HELLO_TIMEOUT_MS = 8000;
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

/** What a session runs over: a websocket, or the "messages" data channel. */
interface Link {
    send(text: string): void;
    isOpen(): boolean;
    close(): void;
}

function socketLink(ws: WebSocket): Link {
    return {
        send: (text) => ws.send(text),
        isOpen: () => ws.readyState === WebSocket.OPEN,
        close: () => {
            if (ws.readyState <= WebSocket.OPEN) ws.close();
        },
    };
}

function channelLink(channel: RTCDataChannel): Link {
    return {
        send: (text) => channel.send(text),
        isOpen: () => channel.readyState === "open",
        close: () => channel.close(),
    };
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
    private link?: Link;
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
            void this.acceptOffer(offer.sdp, offer.streams, (sdp) =>
                this.cloud!.answer(offer.offerId, sdp),
            );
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
        this.closeLink();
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

    /** Cloud: wait for the robot's offer and the welcome on its channel. */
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

    /** LAN: open a websocket and say hello. */
    private openSocket(url: string): Promise<Attempt> {
        const attempt = ++this.attempt;
        let ws: WebSocket;
        try {
            ws = new WebSocket(url);
        } catch (error) {
            console.warn(`Cannot open ${url}:`, error);
            return Promise.resolve("failed");
        }
        const link = socketLink(ws);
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
            if (attempt !== this.attempt) {
                ws.close();
                return;
            }
            this.onLinkMessage(link, safelyParseJSON(event.data));
        };
        ws.onclose = () => this.onLinkClosed(link);
        return this.waitForWelcome(HELLO_TIMEOUT_MS).then((result) => {
            if (result !== "welcome") link.close();
            return result;
        });
    }

    /** Resolves when the robot welcomes or rejects this operator, or after `ms`. */
    private waitForWelcome(ms: number): Promise<Attempt> {
        if (this.welcomed && this.link?.isOpen()) {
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

    private onLinkMessage(link: Link, data: any) {
        if (data === undefined || data === null) return;
        if (!this.welcomed || this.link !== link) {
            if (data.kind === "welcome") {
                this.link = link;
                this.welcomed = true;
                this.lastMessageAt = Date.now();
                console.log(`Connected to ${data.robot}`);
                this.rendezvous.onWelcome(data as RobotWelcome);
                this.settleWelcome("welcome");
                this.onSessionStart?.();
            } else if (data.kind === "rejected") {
                console.warn(`Robot refused this operator: ${data.detail}`);
                if (data.reason === "occupied" || data.reason === "protocol") {
                    this.rejection = "other";
                }
                this.settleWelcome("rejected");
                link.close();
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
            case "offer":
                // LAN only: cloud offers come through the Firebase room.
                void this.acceptOffer(data.sdp, data.streams || {}, (sdp) =>
                    this.sendControl({ kind: "answer", sdp }),
                );
                return;
            case "bye":
                console.log(`Robot ended the session: ${data.reason}`);
                this.closeLink();
                return;
        }
    }

    private onLinkClosed(link: Link) {
        if (this.link !== link) return;
        this.link = undefined;
        this.welcomed = false;
        // A LAN session's media goes with its websocket. A cloud session's link
        // is the peer connection itself, and recovery replaces it.
        if (!this.cloud) this.closePeer();
    }

    // ------------------------------------------------------------- media

    private async acceptOffer(
        sdp: string,
        streams: Record<string, string>,
        sendAnswer: (sdp: string) => void,
    ) {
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
            const channel = event.channel;
            if (channel.label === "telemetry") {
                channel.onmessage = (message) => {
                    if (pc !== this.pc) return;
                    const data = safelyParseJSON(message.data);
                    if (data) this.onMessage(data);
                };
            } else if (channel.label === "messages") {
                // Cloud only: this channel is the session's link.
                const link = channelLink(channel);
                channel.onmessage = (message) => {
                    if (pc !== this.pc) return;
                    this.onLinkMessage(link, safelyParseJSON(message.data));
                };
                channel.onclose = () => this.onLinkClosed(link);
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
            sendAnswer(pc.localDescription.sdp);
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
        if (this.cloud) {
            this.cloud.renegotiate();
        } else {
            this.sendControl({ kind: "renegotiate" });
        }
    }

    private closePeer() {
        const pc = this.pc;
        this.pc = undefined;
        pc?.close();
    }

    // ------------------------------------------------------------- state

    connectionState(): "connected" | "disconnected" {
        return this.welcomed && this.link?.isOpen() ? "connected" : "disconnected";
    }

    /** True while the robot is answering: it pings every second. */
    async isConnected(): Promise<boolean> {
        return (
            this.connectionState() === "connected" &&
            Date.now() - this.lastMessageAt < LINK_TIMEOUT_MS
        );
    }

    sendData(obj: WebRTCMessage | WebRTCMessage[]) {
        if (!this.welcomed || !this.link?.isOpen()) return;
        this.link.send(JSON.stringify(obj));
    }

    private sendControl(message: object) {
        if (this.link?.isOpen()) {
            this.link.send(JSON.stringify(message));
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
            if (this.cloud?.holdsSeat()) {
                // Still the seat holder: a new peer connection is all it takes.
                this.closeLink();
                this.lastRenegotiation = Date.now();
                this.cloud.renegotiate();
                if (
                    (await this.waitForWelcome(CLOUD_CONNECT_TIMEOUT_MS)) ===
                    "welcome"
                ) {
                    return true;
                }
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
        this.sendControl({ kind: "bye" });
        this.stop();
        this.rendezvous.leave();
    }

    /** Close the connections, keeping the seat. */
    stop() {
        this.closeLink();
    }

    private closeLink() {
        const link = this.link;
        this.link = undefined;
        this.welcomed = false;
        this.attempt += 1;
        link?.close();
        this.closePeer();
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
