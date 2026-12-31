import io, { Socket } from "socket.io-client";
import {
    setOperatorInteractionSocket,
    setOperatorVoiceInputRecording,
    setOperatorVoiceSessionToken,
    setOperatorVoiceSvc,
} from "shared/operatorVoiceSession";
import { Rendezvous, RobotEndpoint, RobotWelcome } from "./Rendezvous";

/**
 * The LAN door. The robot's websocket is on the same origin as this page
 * (server.js forwards wss://<host>/teleop to web_teleop_server), and the robot
 * itself decides who drives, so there is no seat to take here. Commands and
 * WebRTC signaling both go over that websocket.
 */
export class LocalRendezvous extends Rendezvous {
    public readonly transport = "local" as const;
    /** socket.io to server.js, for voice logs only. Opened on first use. */
    private voiceSocket: Socket | null = null;

    public configure(_roomName: string | null): Promise<void> {
        return Promise.resolve();
    }

    public join(): Promise<RobotEndpoint | null> {
        const scheme = window.location.protocol === "http:" ? "ws" : "wss";
        return Promise.resolve({
            urls: [`${scheme}://${window.location.host}/teleop`],
            transport: "local",
        });
    }

    public onWelcome(welcome: RobotWelcome): void {
        // @flag voice_control_interface
        const voice = welcome.voice;
        setOperatorVoiceSvc(Boolean(voice?.svc));
        // @flag voice_input_recording
        setOperatorVoiceInputRecording(Boolean(voice?.inputRecording));
        setOperatorVoiceSessionToken(voice?.sessionToken);
        if (!voice?.svc || !voice.sessionToken) return;

        // Voice logs and clips are accepted only from the socket registered with
        // this session's token.
        const token = voice.sessionToken;
        if (!this.voiceSocket) this.voiceSocket = io();
        const socket = this.voiceSocket;
        const register = () =>
            socket.emit(
                "register_operator",
                token,
                (response: { success: boolean }) => {
                    setOperatorInteractionSocket(
                        response?.success ? socket : null,
                    );
                },
            );
        socket.off("connect");
        socket.on("connect", register);
        if (socket.connected) register();
    }

    public leave(): void {
        setOperatorVoiceSessionToken(undefined);
        // @flag voice_control_interface
        setOperatorVoiceSvc(false);
        setOperatorVoiceInputRecording(false);
        setOperatorInteractionSocket(null);
    }
}
