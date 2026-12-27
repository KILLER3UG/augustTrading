/** Is this a phone, the desktop app or a browser? Two separate questions: the desktop app counts as 'web' for Capacitor. */
import { Capacitor } from '@capacitor/core';

/** True on Android and iOS. False when there is no Capacitor, as in tests. */
export const isNativePlatform = (): boolean => {
    try {
        return Capacitor.isNativePlatform();
    } catch {
        return false;
    }
};

/** True in the desktop app, which provides `window.electronAPI`. */
export const isDesktopShell = (): boolean =>
    typeof window !== 'undefined'
    && (window as unknown as { electronAPI?: { isElectron?: boolean } }).electronAPI?.isElectron === true;
