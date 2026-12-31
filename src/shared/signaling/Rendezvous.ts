import { OperatorSeatBlock } from "./operatorSeat";

/**
 * How this operator reaches the robot: over a websocket on the LAN, or, from
 * the cloud, over a WebRTC data channel set up through the Firebase room.
 */
export type RobotEndpoint =
    | { transport: "local"; /** wss:// URLs to try, in order. */ urls: string[] }
    | { transport: "firebase" };

/** The robot's WebRTC offer to this operator, from the Firebase room. */
export interface RobotOffer {
    offerId: string;
    sdp: string;
    /** Stream name by transceiver mid. */
    streams: Record<string, string>;
}

/** WebRTC signaling through the Firebase room, for cloud operators. */
export interface CloudSignaling {
    /** Called with each new offer the robot makes this session. */
    onOffer(listener: (offer: RobotOffer) => void): void;
    answer(offerId: string, sdp: string): void;
    /** Ask the robot for a new peer connection. */
    renegotiate(): void;
    /** Whether this page holds the operator seat. */
    holdsSeat(): boolean;
}

/** What the robot says when it accepts an operator. */
export interface RobotWelcome {
    kind: "welcome";
    sessionId: string;
    robot: string;
    voice?: {
        svc: boolean;
        inputRecording: boolean;
        /** LAN only: lets this page mint voice credentials from server.js itself. */
        sessionToken?: string;
    };
}

export interface RendezvousProps {
    /** The seat was cleared under this operator (left, timed out, or reset). */
    onGoodbye?: () => void;
    /** Another tab of the same account took the seat. */
    onOperatorDisplaced?: () => void;
}

/**
 * Finds the robot and the right to drive it.
 *
 * On the LAN the page and the robot's websocket share an origin, and the robot
 * itself decides who drives. From the cloud, the operator claims the seat in
 * the Firebase room; the robot then offers a peer connection there, and the
 * session runs over its "messages" data channel.
 */
export abstract class Rendezvous {
    /** One browser tab. The robot keys the session, and the Firebase seat, on it. */
    public readonly sessionId: string = crypto.randomUUID();
    public abstract readonly transport: "local" | "firebase";
    protected props: RendezvousProps;

    constructor(props: RendezvousProps) {
        this.props = props;
    }

    /** Sign in, find the robot's room. Resolves once join() may be called. */
    public abstract configure(roomName: string | null): Promise<void>;

    /** Take the seat and learn how to connect. Null when that is not possible now. */
    public abstract join(): Promise<RobotEndpoint | null>;

    /** Signaling through the room, for cloud operators. */
    public signaling(): CloudSignaling | null {
        return null;
    }

    /** Give up the seat. */
    public abstract leave(): void;

    /** The robot accepted this operator. */
    public onWelcome(_welcome: RobotWelcome): void {}

    /** Why the last join() did not get the seat, if another session holds it. */
    public operatorJoinBlock(): OperatorSeatBlock | null {
        return null;
    }

    /** Allow this page to replace a fresh seat held by the same account. */
    public requestOperatorTakeover(): void {}
}
