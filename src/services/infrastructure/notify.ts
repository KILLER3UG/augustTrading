/**
 * Shows a notification of the computer or phone, for the whole app: in the browser, on the desktop (`notify_show`) and
 * on phones (Capacitor). Nothing is shown while the trader has the app in front of them. A failure never stops the
 * caller. When the trader sets an alert, call ensureNotifyPermission() then, so that the permission is there when it
 * fires.
 */

let permission: 'unknown' | 'granted' | 'denied' = 'unknown';
let nativeReady: boolean | null = null;

const isNative = async (): Promise<boolean> => {
    if (nativeReady !== null) return nativeReady;
    try {
        const { Capacitor } = await import('@capacitor/core');
        nativeReady = Capacitor.isNativePlatform();
    } catch {
        nativeReady = false;
    }
    return nativeReady;
};

export const isForeground = async (): Promise<boolean> => {
    try {
        if (await isNative()) {
            const { App } = await import('@capacitor/app');
            const state = await App.getState();
            return state.isActive;
        }
        // Only the desktop app itself knows: a window hidden in the tray still counts as visible for the page.
        const inFront = typeof window !== 'undefined' ? window.electronAPI?.isWindowInFront : undefined;
        if (inFront) return await inFront();
    } catch {
        // Unknown state must not suppress a backgrounded alert.
        return false;
    }
    // `document.hidden` isn't enough: a window behind another one is visible but not in use. So check the focus too.
    return typeof document !== 'undefined'
        && !document.hidden
        && (typeof document.hasFocus !== 'function' || document.hasFocus());
};

/** Asks for permission once. Returns whether notifications are possible. */
export const ensureNotifyPermission = async (): Promise<boolean> => {
    if (typeof window !== 'undefined' && window.electronAPI?.showNotification) return true;
    if (permission === 'granted') return true;
    if (permission === 'denied') return false;
    try {
        if (await isNative()) {
            const { LocalNotifications } = await import('@capacitor/local-notifications');
            const check = await LocalNotifications.checkPermissions();
            if (check.display === 'granted') { permission = 'granted'; return true; }
            const req = await LocalNotifications.requestPermissions();
            permission = req.display === 'granted' ? 'granted' : 'denied';
            return permission === 'granted';
        }
        if (typeof window !== 'undefined' && 'Notification' in window) {
            if (Notification.permission === 'granted') { permission = 'granted'; return true; }
            if (Notification.permission === 'denied') { permission = 'denied'; return false; }
            const result = await Notification.requestPermission();
            permission = result === 'granted' ? 'granted' : 'denied';
            return permission === 'granted';
        }
    } catch {
        permission = 'unknown';
    }
    return false;
};

/** Shows a notification, with `silent` without a sound. True if it was shown. */
export const notify = async (
    title: string,
    body: string,
    opts: { silent?: boolean; tag?: string; force?: boolean } = {},
): Promise<boolean> => {
    if (!title && !body) return false;
    try {
        if (!opts.force && await isForeground()) return false;
        const shell = typeof window !== 'undefined' ? window.electronAPI?.showNotification : undefined;
        if (shell) return await shell(title, body, opts.silent === true);
        if (await isNative()) {
            const { LocalNotifications } = await import('@capacitor/local-notifications');
            const check = await LocalNotifications.checkPermissions();
            if (check.display !== 'granted') {
                const req = await LocalNotifications.requestPermissions();
                if (req.display !== 'granted') return false;
            }
            await LocalNotifications.schedule({
                notifications: [{
                    title, body,
                    id: Date.now() % 2147483647,
                    schedule: { at: new Date() },
                    sound: opts.silent ? null : undefined,
                } as never],
            });
            return true;
        }
        if (typeof window !== 'undefined' && 'Notification' in window) {
            if (Notification.permission !== 'granted') {
                const granted = await ensureNotifyPermission();
                if (!granted) return false;
            }
            const n = new Notification(title, {
                body,
                tag: opts.tag,
                icon: '/favicon.png',
                silent: opts.silent === true,
            });
            // Auto-close so the tray doesn't pile up; some browsers ignore this.
            n.onclick = () => { try { n.close(); } catch { /* noop */ } };
            window.setTimeout(() => { try { n.close(); } catch { /* noop */ } }, 12_000);
            return true;
        }
    } catch {
        // best-effort — never throw at the caller
    }
    return false;
};

/** Test hook: reset the cached permission/native probe. */
