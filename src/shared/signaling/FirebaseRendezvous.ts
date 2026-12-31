import {
    firebaseSeatBlock,
    firebaseSeatHeldByOther,
    OPERATOR_SEAT_HEARTBEAT_MS,
    OperatorSeatBlock,
} from "./operatorSeat";
import { Rendezvous, RendezvousProps, RobotEndpoint } from "./Rendezvous";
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

/** What the robot writes to rooms/<robotUid>/robot/wss for the seat holder. */
interface RobotWss {
    sessionId: string;
    token: string;
    urls: string[];
    issuedAt: number;
}

/**
 * The cloud door, through the Firebase Realtime Database room of the robot.
 *
 * The operator claims rooms/<robotUid>/operator by transaction and keeps it
 * fresh with a heartbeat; the robot answers in rooms/<robotUid>/robot/wss with
 * the websocket URLs and a token for this session.
 */
export class FirebaseRendezvous extends Rendezvous {
    /**
     * Deadline for configure(). An unreachable Realtime Database queues work
     * instead of failing, and an unauthenticated page never reaches the branch
     * that resolves, so without this the call waits for the life of the tab.
     */
    private static readonly CONFIGURE_TIMEOUT_MS = 20000;
    /** How long the robot gets to answer a seat claim with its endpoint. */
    private static readonly ENDPOINT_TIMEOUT_MS = 15000;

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
    private robotWss: RobotWss | null = null;
    private wssListeners = new Set<() => void>();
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

    /** Follow the seat (to notice losing it) and the robot's endpoint. */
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
                ref(this.db, "rooms/" + this.roomUid + "/robot/wss"),
                (snapshot) => {
                    this.robotWss = snapshot.val();
                    this.wssListeners.forEach((listener) => listener());
                },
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

    /** The robot's endpoint for this session, once it has written one. */
    private waitForEndpoint(): Promise<RobotWss | null> {
        const mine = () =>
            this.robotWss?.sessionId === this.sessionId &&
            Array.isArray(this.robotWss.urls) &&
            this.robotWss.urls.length > 0
                ? this.robotWss
                : null;
        if (mine()) return Promise.resolve(mine());
        return new Promise((resolve) => {
            const listener = () => {
                const wss = mine();
                if (!wss) return;
                done(wss);
            };
            const timer = setTimeout(
                () => done(null),
                FirebaseRendezvous.ENDPOINT_TIMEOUT_MS,
            );
            const done = (wss: RobotWss | null) => {
                clearTimeout(timer);
                this.wssListeners.delete(listener);
                resolve(wss);
            };
            this.wssListeners.add(listener);
        });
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
        const wss = await this.waitForEndpoint();
        if (!wss) {
            console.warn("The robot did not answer the seat claim with an endpoint");
            return null;
        }
        return { urls: wss.urls, token: wss.token, transport: "firebase" };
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
