/**
 * runtimePlatform - which runtime this renderer is inside, asked in one place.
 *
 * The desktop shell is Tauri, but it presents the retired Electron surface
 * (`window.electronAPI`), and Capacitor reports 'web' there - so "native" and
 * "desktop" are two different questions with two different answers.
 *
 * Both checks are cheap and import-light on purpose: database, backup, export
 * and capture code all branch on them, and none of those should pull a feature
 * in just to ask where it is running.
 */
import { Capacitor } from '@capacitor/core';

/**
 * True on Capacitor native (Android/iOS). Wrapped because a test or SSR host
 * may have no Capacitor bridge at all - there the answer is "no", not a crash.
 */
export const isNativePlatform = (): boolean => {
    try {
        return Capacitor.isNativePlatform();
    } catch {
        return false;
    }
};

/**
 * True when the desktop shell's `window.electronAPI` is installed. A browser
 * has no bridge, and a Node test has no `window` at all.
 */
export const isDesktopShell = (): boolean =>
    typeof window !== 'undefined'
    && (window as unknown as { electronAPI?: { isElectron?: boolean } }).electronAPI?.isElectron === true;
