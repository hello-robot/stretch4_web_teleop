import {
    firebaseSeatBlock,
    firebaseSeatHeldByOther,
    OPERATOR_SEAT_HEARTBEAT_MS,
    OperatorSeatBlock,
} from "./operatorSeat";
import {
    CloudSignaling,
    Rendezvous,
    RendezvousProps,
    RobotEndpoint,
    RobotOffer,
} from "./Rendezvous";
import { initializeApp, FirebaseOptions } from "firebase/app";
import { getAuth, onAuthStateChanged, Auth } from "firebase/auth";
import {
    getDatabase,
    ref,
    onValue,
    get,
    update,
    onDisconnect,
    runTransaction,
    Database,
    Unsubscribe,
} from "firebase/database";

/** What the robot writes to rooms/<robotUid>/robot/sessionDescription. */
interface RoomOffer {
    type: "offer";
    sdp: string;
    sessionId: string;
    offerId: string;
    streams?: { mid: string; name: string }[];
}

/** cameraInfo key the seat holder bumps to ask for a new peer connection. */
const RENEGOTIATE_KEY = "hr-renegotiate";

/**
 * The cloud door, through the Firebase Realtime Database room of the robot.
 *
 * The operator claims rooms/<robotUid>/operator by transaction and keeps it
 * fresh with a heartbeat. The robot then posts a WebRTC offer for this session
 * in rooms/<robotUid>/robot/sessionDescription; the operator answers in its own
 * seat. Commands and telemetry travel over that peer connection, so the
 * operator never opens a connection to the robot.
 */
export class FirebaseRendezvous extends Rendezvous implements CloudSignaling {
    /**
     * Deadline for configure(). An unreachable Realtime Database queues work
     * instead of failing, and an unauthenticated page never reaches the branch
     * that resolves, so without this the call waits for the life of the tab.
     */
    private static readonly CONFIGURE_TIMEOUT_MS = 20000;

    public readonly transport = "firebase" as const;
    private auth: Auth;
    private db: Database;
    private uid: string | undefined;
    private alias: string | undefined;
    private roomUid: string | undefined;
    private isJoined = false;
    private seatBlock: OperatorSeatBlock | null = null;
    /** Set when this tab explicitly chose Launch to replace its other session. */
    private takeover = false;
    private leaveEpoch = 0;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private lastOfferId: string | undefined;
    private offerListeners: ((offer: RobotOffer) => void)[] = [];
    private unsubscribers: Unsubscribe[] = [];

    constructor(props: RendezvousProps, config: FirebaseOptions) {
        super(props);
        const app = initializeApp(config);
        this.auth = getAuth(app);
        this.db = getDatabase(app);
    }

    private seatRef() {
        return ref(this.db, "rooms/" + this.roomUid + "/operator");
    }

    /** The robot's uid for the room of `roomName`, among the robots this operator is assigned. */
    private async findRoomUid(roomName: string): Promise<string> {
        const snapshot = await get(
            ref(this.db, "assignments/" + this.alias + "/robots"),
        );
        const robots = snapshot.val() || {};
        for (const [robotKey, isActive] of Object.entries(robots)) {
            if (!isActive) continue;
            const robotInfo = (
                await get(ref(this.db, "robots/" + robotKey))
            ).val();
            if (
                robotInfo &&
                (robotInfo.name || robotKey) === roomName &&
                robotInfo.uid
            ) {
                return robotInfo.uid;
            }
        }
        throw new Error(`Robot room is not assigned: ${roomName}`);
    }

    public configure(roomName: string | null): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const configured = new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => {
                reject(
                    new Error(
                        "FirebaseRendezvous: configure timed out after " +
                            FirebaseRendezvous.CONFIGURE_TIMEOUT_MS +
                            "ms",
                    ),
                );
            }, FirebaseRendezvous.CONFIGURE_TIMEOUT_MS);

            onAuthStateChanged(this.auth, async (user) => {
                this.uid = user ? user.uid : undefined;
                if (!user) return;
                try {
                    const alias =
                        (await get(ref(this.db, "uids/" + this.uid))).val() ||
                        this.uid;
                    this.alias = alias;
                    const assignment =
                        (await get(ref(this.db, "assignments/" + alias))).val() ||
                        {};
                    if (assignment.role && assignment.role !== "operator") {
                        throw new Error(
                            "This account is not an operator account",
                        );
                    }
                    if (!roomName) throw new Error("No robot was named");
                    this.roomUid = await this.findRoomUid(roomName);
                    this.watchRoom();
                    resolve();
                } catch (error) {
                    console.error("FirebaseRendezvous: configure failed", error);
                    reject(error);
                }
            });
        });
        return configured.finally(() => clearTimeout(timer));
    }

    /** Follow the seat (to notice losing it) and the robot's offers. */
    private watchRoom() {
        this.unsubscribers.forEach((unsubscribe) => unsubscribe());
        this.unsubscribers = [
            onValue(this.seatRef(), (snapshot) => {
                const seat = snapshot.val();
                const displaced =
                    seat?.active === true && seat.sessionId !== this.sessionId;
                if (
                    this.isJoined &&
                    (!seat || seat.active === false || displaced)
                ) {
                    console.log(
                        displaced
                            ? "Operator seat replaced by another session"
                            : "Operator seat cleared",
                    );
                    this.stopSeatHeartbeat();
                    onDisconnect(this.seatRef()).cancel();
                    this.isJoined = false;
                    this.leaveEpoch += 1;
                    if (displaced && this.props.onOperatorDisplaced) {
                        this.props.onOperatorDisplaced();
                    } else {
                        this.props.onGoodbye?.();
                    }
                }
            }),
            onValue(
                ref(
                    this.db,
                    "rooms/" + this.roomUid + "/robot/sessionDescription",
                ),
                (snapshot) => this.onRoomOffer(snapshot.val()),
            ),
        ];
    }

    public operatorJoinBlock(): OperatorSeatBlock | null {
        return this.seatBlock;
    }

    public requestOperatorTakeover(): void {
        this.takeover = true;
    }

    private operatorRelease() {
        return {
            active: false,
            transport: "firebase",
            uid: this.uid,
            alias: this.alias || this.uid,
            sessionId: this.sessionId,
            claimedAt: Date.now(),
        };
    }

    private stopSeatHeartbeat() {
        if (this.heartbeatTimer !== undefined) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }

    private startSeatHeartbeat() {
        this.stopSeatHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (!this.isJoined || !this.roomUid) return;
            update(this.seatRef(), { claimedAt: Date.now() });
        }, OPERATOR_SEAT_HEARTBEAT_MS);
    }

    /**
     * One live operator for this robot. A fresh firebase seat stays exclusive
     * even for the same account. A missing or stale claimedAt can be taken by
     * anyone assigned to the robot. An active local seat stays exclusive.
     */
    private async claimOperatorSeat(): Promise<boolean> {
        const result = await runTransaction(this.seatRef(), (current) => {
            if (
                firebaseSeatHeldByOther(
                    current,
                    this.uid,
                    this.sessionId,
                    Date.now(),
                    this.takeover,
                )
            ) {
                return;
            }
            const email = this.auth.currentUser?.email || undefined;
            return {
                active: true,
                transport: "firebase",
                uid: this.uid || null,
                alias: this.alias || this.uid || null,
                sessionId: this.sessionId,
                claimedAt: Date.now(),
                ...(email ? { email } : {}),
            };
        });
        if (!result.committed) {
            const block = firebaseSeatBlock(
                result.snapshot.val(),
                this.uid,
                this.sessionId,
                Date.now(),
                this.takeover,
            );
            this.seatBlock = block ?? "other";
            if (this.seatBlock !== "same-account") {
                console.log("Another operator is already active");
            }
            return false;
        }
        this.seatBlock = null;
        onDisconnect(this.seatRef()).set(this.operatorRelease());
        this.leaveEpoch += 1;
        this.isJoined = true;
        this.startSeatHeartbeat();
        return true;
    }

    /** Hand a new offer for this session to the connection. */
    private onRoomOffer(offer: RoomOffer | null) {
        if (
            !offer ||
            offer.type !== "offer" ||
            offer.sessionId !== this.sessionId ||
            typeof offer.sdp !== "string" ||
            offer.offerId === this.lastOfferId
        ) {
            return;
        }
        this.lastOfferId = offer.offerId;
        const streams: Record<string, string> = {};
        for (const stream of offer.streams ?? []) {
            streams[stream.mid] = stream.name;
        }
        const robotOffer = { offerId: offer.offerId, sdp: offer.sdp, streams };
        this.offerListeners.forEach((listener) => listener(robotOffer));
    }

    public signaling(): CloudSignaling {
        return this;
    }

    public onOffer(listener: (offer: RobotOffer) => void): void {
        this.offerListeners.push(listener);
    }

    public answer(offerId: string, sdp: string): void {
        if (!this.isJoined) return;
        update(this.seatRef(), {
            sessionDescription: { type: "answer", sdp, offerId },
        }).catch((err) =>
            console.error("FirebaseRendezvous: answer failed", err),
        );
    }

    public renegotiate(): void {
        if (!this.isJoined) return;
        update(this.seatRef(), {
            cameraInfo: { [RENEGOTIATE_KEY]: crypto.randomUUID() },
        }).catch((err) =>
            console.error("FirebaseRendezvous: renegotiate failed", err),
        );
    }

    public holdsSeat(): boolean {
        return this.isJoined;
    }

    public async join(): Promise<RobotEndpoint | null> {
        this.seatBlock = null;
        if (!this.roomUid) return null;
        try {
            const robotActive = (
                await get(ref(this.db, "rooms/" + this.roomUid + "/robot/active"))
            ).val();
            if (!robotActive) {
                console.log("Robot is not active");
                return null;
            }
            if (!(await this.claimOperatorSeat())) return null;
        } catch (err) {
            console.error("FirebaseRendezvous: operator join failed", err);
            return null;
        }
        return { transport: "firebase" };
    }

    public leave(): void {
        if (!this.roomUid || !this.isJoined) return;
        this.isJoined = false;
        this.stopSeatHeartbeat();
        const epoch = ++this.leaveEpoch;
        const seatRef = this.seatRef();
        const sessionId = this.sessionId;
        const release = this.operatorRelease();
        // Keep onDisconnect armed until the release lands. A tab close often
        // dies before this write finishes; the queued disconnect still clears us.
        runTransaction(seatRef, (current) => {
            if (this.leaveEpoch !== epoch || this.isJoined) return;
            if (!current || current.sessionId !== sessionId) return;
            return release;
        })
            .then((result) => {
                if (
                    result.committed &&
                    this.leaveEpoch === epoch &&
                    !this.isJoined
                ) {
                    onDisconnect(seatRef).cancel();
                }
            })
            .catch((err) => {
                console.error("FirebaseRendezvous: leave failed", err);
            });
    }
}
