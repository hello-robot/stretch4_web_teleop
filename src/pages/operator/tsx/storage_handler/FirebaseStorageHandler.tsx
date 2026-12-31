import { StorageHandler } from "./StorageHandler";
import { LayoutDefinition } from "../utils/component_definitions";

import {
    FirebaseOptions,
    FirebaseError,
    getApp,
    FirebaseApp,
} from "firebase/app";
import {
    Auth,
    getAuth,
    User,
    onAuthStateChanged,
} from "firebase/auth";
import {
    Database,
    getDatabase,
    child,
    get,
    ref,
    update,
    push,
} from "firebase/database";
import { RobotPose } from "shared/util";
import { Transform } from "shared/geometry";

function stripUndefined(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value
            .filter((item) => item !== undefined)
            .map((item) => stripUndefined(item));
    }
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .filter(([, entry]) => entry !== undefined)
                .map(([key, entry]) => [key, stripUndefined(entry)]),
        );
    }
    return value;
}

/** Uses Firebase to store data. */
export class FirebaseStorageHandler extends StorageHandler {
    private config: FirebaseOptions;
    private app: FirebaseApp;
    private database: Database;
    public auth: Auth;

    public userEmail: string;
    public uid: string;
    public alias?: string;
    private layouts: { [name: string]: LayoutDefinition };
    private currentLayout: LayoutDefinition | null;
    private poses: { [name: string]: RobotPose };
    private mapPoses: { [name: string]: Transform };
    private mapPoseTypes: { [name: string]: string };
    private recordings: { [name: string]: RobotPose[] };
    private markerNames: string[];
    private markerIDs: string[];

    constructor(
        onStorageHandlerReadyCallback: () => void,
        config: FirebaseOptions
    ) {
        super(onStorageHandlerReadyCallback);
        this.config = config;
        this.app = getApp();
        this.database = getDatabase(this.app);
        this.auth = getAuth(this.app);

        this.userEmail = "";
        this.uid = "";
        this.alias = undefined;
        this.layouts = {};
        this.currentLayout = null;
        this.poses = {};
        this.mapPoses = {};
        this.mapPoseTypes = {};
        this.recordings = {};
        this.markerNames = [];
        this.markerIDs = [];
        onAuthStateChanged(this.auth, (user) =>
            this.handleAuthStateChange(user)
        );
    }

    private handleAuthStateChange(user: User | null) {
        if (user) {
            this.uid = user.uid;
            this.userEmail = user.email!;

            this.getUserDataFirebase()
                .then(async (userData) => {
                    this.layouts = userData.layouts;
                    this.currentLayout = userData.currentLayout;
                    this.mapPoses = userData.map_poses;
                    this.mapPoseTypes = userData.map_pose_types;
                    this.recordings = userData.recordings ?? {};

                    this.onReadyCallback();
                })
                .catch((error) => {
                    console.log(
                        "No saved layouts or storage data found for user (using defaults):",
                        this.alias || this.uid
                    );
                    this.onReadyCallback();
                });
        }
    }

    private async getUserDataFirebase() {
        let lookupId = this.uid;
        try {
            const aliasSnapshot = await get(child(ref(this.database), "uids/" + this.uid));
            if (aliasSnapshot.exists()) {
                lookupId = aliasSnapshot.val();
                this.alias = lookupId;
            }
        } catch (e) {
            console.warn("Failed to lookup alias for storage data", e);
        }

        const snapshot = await get(
            child(ref(this.database), "/operators/" + lookupId)
        );

        if (snapshot.exists()) {
            return snapshot.val();
        } else {
            throw "No data available";
        }
    }

    private handleError(error: FirebaseError) {
        const errorCode = error.code;
        const errorMessage = error.message;
        console.error("firebaseError: " + errorCode + ": " + errorMessage);
        console.trace();
        return Promise.reject();
    }

    public loadCustomLayout(layoutName: string): LayoutDefinition {
        let layout = this.layouts![layoutName];
        if (!layout) throw Error(`Could not load custom layout ${layoutName}`);
        return JSON.parse(JSON.stringify(layout));
    }

    public saveCustomLayout(
        layout: LayoutDefinition,
        layoutName: string
    ): void {
        this.layouts[layoutName] = layout;
        this.writeLayouts(this.layouts);
    }

    public saveCurrentLayout(layout: LayoutDefinition): void {
        const saved = stripUndefined(layout) as LayoutDefinition;
        this.currentLayout = saved;

        let updates: any = {};
        const targetId = this.alias || this.uid;
        updates["/operators/" + targetId + "/currentLayout"] = saved;
        update(ref(this.database), updates).catch((error) =>
            this.handleError(error),
        );
    }

    public loadCurrentLayout(): LayoutDefinition | null {
        return this.currentLayout;
    }

    public getCustomLayoutNames(): string[] {
        if (!this.layouts) return [];
        return Object.keys(this.layouts);
    }

    private async writeLayouts(layouts: { [name: string]: LayoutDefinition }) {
        this.layouts = layouts;

        let updates: any = {};
        const targetId = this.alias || this.uid;
        updates["/operators/" + targetId + "/layouts"] = stripUndefined(layouts);
        return update(ref(this.database), updates);
    }

    public getMapPoseNames(): string[] {
        if (!this.mapPoses) return [];
        return Object.keys(this.mapPoses);
    }

    public saveMapPose(name: string, pose: Transform, poseType: string) {
        if (!this.mapPoses) this.mapPoses = {};
        if (!this.mapPoseTypes) this.mapPoseTypes = {};
        if (!this.mapPoses) this.mapPoses = {};
        if (!this.mapPoseTypes) this.mapPoseTypes = {};
        this.mapPoses[name] = pose;
        this.mapPoseTypes[name] = poseType;
        this.writeMapPoses(this.mapPoses);
        this.writeMapPoseTypes(this.mapPoseTypes);
    }

    private async writeMapPoses(poses: { [name: string]: Transform }) {
        this.mapPoses = poses;

        let updates: any = {};
        const targetId = this.alias || this.uid;
        updates["/operators/" + targetId + "/map_poses"] = poses;
        return update(ref(this.database), updates);
    }

    private async writeMapPoseTypes(poseTypes: { [name: string]: string }) {
        this.mapPoseTypes = poseTypes;

        let updates: any = {};
        const targetId = this.alias || this.uid;
        updates["/operators/" + targetId + "/map_pose_types"] = poseTypes;
        return update(ref(this.database), updates);
    }

    public getMapPose(poseName: string): Transform {
        let pose = this.mapPoses![poseName];
        if (!pose) throw Error(`Could not load pose ${poseName}`);
        return JSON.parse(JSON.stringify(pose));
    }

    public getMapPoses(): Transform[] {
        const poseNames = this.getMapPoseNames();
        var poses: Transform[] = [];
        poseNames.forEach((poseName) => {
            const pose = this.getMapPose(poseName);
            poses.push(pose);
        });
        return poses;
    }

    public getMapPoseTypes(): string[] {
        if (!this.mapPoseTypes) return [];
        return Object.keys(this.mapPoseTypes);
    }

    public deleteMapPose(poseName: string): void {
        let pose = this.mapPoses![poseName];
        if (!pose) throw Error(`Could not delete pose ${poseName}`);
        delete this.mapPoses[poseName];
        delete this.mapPoseTypes[poseName];
        this.writeMapPoses(this.mapPoses);
        this.writeMapPoseTypes(this.mapPoseTypes);
    }

    public getRecordingNames(): string[] {
        if (!this.recordings) return [];
        return Object.keys(this.recordings);
    }

    public getRecording(recordingName: string): RobotPose[] {
        let recording = this.recordings![recordingName];
        if (!recording)
            throw Error(`Could not load recording ${recordingName}`);
        return JSON.parse(JSON.stringify(recording));
    }

    public savePoseRecording(recordingName: string, poses: RobotPose[]): void {
        this.recordings[recordingName] = poses;
        this.writeRecordings(this.recordings);
    }

    private async writeRecordings(recordings: { [name: string]: RobotPose[] }) {
        this.recordings = recordings;

        let updates: any = {};
        const targetId = this.alias || this.uid;
        updates["/operators/" + targetId + "/recordings"] = recordings;
        return update(ref(this.database), updates);
    }

    public deleteRecording(recordingName: string): void {
        let recording = this.recordings![recordingName];
        if (!recording)
            throw Error(`Could not delete recording ${recordingName}`);
        delete this.recordings[recordingName];
        this.writeRecordings(this.recordings);
    }

    /** Pin order is not persisted for Firebase storage (local-only feature). */
    public getPinnedRecordingNames(): string[] {
        return [];
    }

    public setPinnedRecordingNames(_names: string[]): void {
    }

    public renamePinnedRecording(_oldName: string, _newName: string): void {
    }
}
