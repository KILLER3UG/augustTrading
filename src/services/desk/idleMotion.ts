/**
 * idleMotion — per-user "keep the screen still" preference.
 *
 * Persists to localStorage under `desk_idle_motion_v1_<user>` (the key predates
 * the 2D desk view that is now gone; renaming it would orphan the stored choice)
 * and exposes a React-friendly pub/sub so the Settings menu toggle and the
 * body class stay in sync.
 *
 * The CSS gates the infinite indicators on this pref via the `motion-reduced`
 * body class. prefers-reduced-motion is a separate, OS-level signal; this is
 * the user-tunable equivalent.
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

/** Set the setting for the active (or specified) user. Applies the body class
 *  and notifies subscribers when targeting the active user. */
export const setIdleMotionEnabled = (enabled: boolean, username?: string): void => {
    write(enabled, username);
    if (!username || username.toLowerCase() === getActiveUsername().toLowerCase()) {
        applyToBody(enabled);
        motionChanges.emit(enabled);
    }
};

/** Subscribe to setting changes. Returns an unsubscribe fn. */
export const subscribeIdleMotion = motionChanges.subscribe;

/** Apply the active user's stored preference to the body class.
 *  Call on app startup so the body class reflects the persisted
 *  value before the first running indicator paints. */
export const reapplyIdleMotionClass = (): void => {
    applyToBody(read());
};
