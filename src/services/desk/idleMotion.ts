/**
 * The setting to keep the screen still, per profile. The styles look for `motion-reduced` on the body. The system's own
 * setting for less motion counts separately. The key has an old name (`desk_idle_motion_v1_<user>`); changing it would
 * lose the choice.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { createEmitter } from '../../utils/emitter';

const STORAGE_KEY_PREFIX = 'desk_idle_motion_v1';
const DEFAULT_VALUE = true;

/** Setting changed. Live iteration; a listener's throw escapes to the setter. */
const motionChanges = createEmitter<boolean>({ isolateErrors: false, snapshot: false });

const storageKey = (username?: string): string =>
    `${STORAGE_KEY_PREFIX}_${(username && username.trim()) ? username.trim() : getActiveUsername()}`;

const read = (username?: string): boolean => {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_VALUE;
    const raw = window.localStorage.getItem(storageKey(username));
    if (raw === null) return DEFAULT_VALUE;
    return raw !== '0' && raw !== 'false';
};

const write = (value: boolean, username?: string): void => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
        window.localStorage.setItem(storageKey(username), value ? '1' : '0');
    } catch {
        // Quota / private mode — ignore.
    }
};

const applyToBody = (enabled: boolean): void => {
    if (typeof document === 'undefined') return;
    document.body.classList.toggle('motion-reduced', !enabled);
};

applyToBody(DEFAULT_VALUE);

/** Read the current setting for the active (or specified) user. */
export const getIdleMotionEnabled = (username?: string): boolean => read(username);

/** Stores it. For the open profile it also takes effect at once. */
export const setIdleMotionEnabled = (enabled: boolean, username?: string): void => {
    write(enabled, username);
    if (!username || username.toLowerCase() === getActiveUsername().toLowerCase()) {
        applyToBody(enabled);
        motionChanges.emit(enabled);
    }
};

/** Subscribe to setting changes. Returns an unsubscribe fn. */
export const subscribeIdleMotion = motionChanges.subscribe;

/** Call it at start, before anything moves. */
export const reapplyIdleMotionClass = (): void => {
    applyToBody(read());
};
