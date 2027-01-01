import { FirebaseOptions } from "firebase/app";
import { FirebaseRendezvous } from "./FirebaseRendezvous";
import { LocalRendezvous } from "./LocalRendezvous";
import { Rendezvous, RendezvousProps } from "./Rendezvous";

/**
 * The rendezvous for the bundle this page was built as. The URL an operator
 * opened decides the bundle, and the bundle decides the door: the LAN bundle
 * connects to the websocket on its own origin, the cloud bundle goes through
 * the Firebase room first.
 */
export function createRendezvous(props: RendezvousProps): Rendezvous {
    if (process.env.storage === "firebase") {
        const config: FirebaseOptions = {
            apiKey: process.env.PUBLIC_FIREBASE_API_KEY,
            authDomain: process.env.PUBLIC_FIREBASE_AUTH_DOMAIN,
            databaseURL: process.env.PUBLIC_FIREBASE_DATABASE_URL,
            projectId: process.env.PUBLIC_FIREBASE_PROJECT_ID,
            storageBucket: process.env.PUBLIC_FIREBASE_STORAGE_BUCKET,
            messagingSenderId: process.env.PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
            appId: process.env.PUBLIC_FIREBASE_APP_ID,
            measurementId: process.env.PUBLIC_FIREBASE_MEASUREMENT_ID,
        };
        return new FirebaseRendezvous(props, config);
    }
    return new LocalRendezvous(props);
}
