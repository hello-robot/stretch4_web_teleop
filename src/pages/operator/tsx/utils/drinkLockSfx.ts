import UIfx from "uifx";
import lockSoundUrl from "operator/sfx/lock.m4a";
import unlockSoundUrl from "operator/sfx/unlock.m4a";

let lockSfx: UIfx | undefined;
let unlockSfx: UIfx | undefined;

function getDrinkLockSfx(): { lock: UIfx; unlock: UIfx } {
    if (!lockSfx) {
        lockSfx = new UIfx(lockSoundUrl, { volume: 0.7, throttleMs: 100 });
    }
    if (!unlockSfx) {
        unlockSfx = new UIfx(unlockSoundUrl, { volume: 0.7, throttleMs: 100 });
    }
    return { lock: lockSfx, unlock: unlockSfx };
}

/**
 * Play the DrinkLock lock or unlock UI sound effect.
 */
export function playDrinkLockSfx(locked: boolean): void {
    try {
        const sfx = getDrinkLockSfx();
        (locked ? sfx.lock : sfx.unlock).play();
    } catch (err) {
        console.warn("Failed to play DrinkLock SFX:", err);
    }
}
