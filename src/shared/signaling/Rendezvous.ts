import { OperatorSeatBlock } from "./operatorSeat";

/** Where and how this operator connects to the robot's websocket. */
export interface RobotEndpoint {
    /** wss:// URLs to try, in order. */
    urls: string[];
    /** Proof of the Firebase seat; LAN operators need none. */
    token?: string;
    transport: "local" | "firebase";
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
 * Finds the robot's websocket and the right to drive it.
 *
 * On the LAN the page and the websocket share an origin and anyone who can open
 * the page may drive. From the cloud, the operator first claims the seat in
 * the Firebase room; the robot answers there with the websocket URLs and a
 * token for this session.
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

    /** Take the seat and learn where to connect. Null when that is not possible now. */
    public abstract join(): Promise<RobotEndpoint | null>;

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
