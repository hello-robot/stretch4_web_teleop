/**
 * Speech to text for the AI view's task box, with the browser's speech recognition
 * (Chrome, Edge, Safari including iOS). While it listens, the Realtime voice session's
 * microphone is muted so one utterance is not handled twice.
 */

import React from "react";
import {
    getVoiceStatusSnapshot,
    setVoiceStatus,
} from "../../voice/voiceStatusStore";

type Recognition = {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    start: () => void;
    stop: () => void;
    abort: () => void;
    onresult: ((event: any) => void) | null;
    onerror: ((event: any) => void) | null;
    onend: (() => void) | null;
};

function recognitionClass(): (new () => Recognition) | undefined {
    const w = window as any;
    return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export interface Dictation {
    supported: boolean;
    listening: boolean;
    /** Words heard so far in this utterance, not yet final. */
    interim: string;
    error?: string;
    start: () => void;
    stop: () => void;
}

/**
 * Args:
 *     onFinal: Called with each finished utterance.
 */
export function useDictation(onFinal: (text: string) => void): Dictation {
    const supported = Boolean(recognitionClass());
    const [listening, setListening] = React.useState(false);
    const [interim, setInterim] = React.useState("");
    const [error, setError] = React.useState<string>();
    const recognition = React.useRef<Recognition | null>(null);
    const restoreMicMuted = React.useRef<boolean | null>(null);
    const onFinalRef = React.useRef(onFinal);
    onFinalRef.current = onFinal;

    const finish = React.useCallback(() => {
        setListening(false);
        setInterim("");
        recognition.current = null;
        if (restoreMicMuted.current !== null) {
            setVoiceStatus({ micMuted: restoreMicMuted.current });
            restoreMicMuted.current = null;
        }
    }, []);

    const stop = React.useCallback(() => {
        recognition.current?.stop();
    }, []);

    const start = React.useCallback(() => {
        const Recognition = recognitionClass();
        if (!Recognition || recognition.current) return;
        const r = new Recognition();
        r.lang = navigator.language || "en-US";
        r.continuous = false;
        r.interimResults = true;
        r.onresult = (event: any) => {
            let heard = "";
            for (let i = event.resultIndex; i < event.results.length; i++) {
                const result = event.results[i];
                if (result.isFinal) {
                    const text = String(result[0]?.transcript ?? "").trim();
                    if (text) onFinalRef.current(text);
                } else {
                    heard += result[0]?.transcript ?? "";
                }
            }
            setInterim(heard);
        };
        r.onerror = (event: any) => {
            const code = String(event?.error ?? "error");
            if (code !== "no-speech" && code !== "aborted") {
                setError(
                    code === "not-allowed"
                        ? "Microphone permission was denied."
                        : `Voice input failed (${code}).`
                );
            }
        };
        r.onend = finish;
        restoreMicMuted.current = getVoiceStatusSnapshot().micMuted;
        setVoiceStatus({ micMuted: true });
        setError(undefined);
        recognition.current = r;
        try {
            r.start();
            setListening(true);
        } catch (err) {
            setError(String(err));
            finish();
        }
    }, [finish]);

    React.useEffect(() => () => recognition.current?.abort(), []);

    return { supported, listening, interim, error, start, stop };
}
