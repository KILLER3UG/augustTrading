/**
 * Sets the status bar on phones: dark, with white icons, over the page. Without it the header would be under the
 * camera. Does nothing elsewhere.
 */

import { devLog } from '../../utils/devLog';

const APP_BG_COLOR = '#131313'; // --color-surface-backdrop, matches index.css / manifest.json

export const initNativeStatusBar = async (): Promise<void> => {
    try {
        // Loaded only when needed, because it is missing on the web.
        const { Capacitor } = await import('@capacitor/core');
        if (!Capacitor.isNativePlatform()) return;

        const { StatusBar, Style } = await import('@capacitor/status-bar');
        await StatusBar.setStyle({ style: Style.Light });
        await StatusBar.setBackgroundColor({ color: APP_BG_COLOR });
        // The page reaches under the bar, and `env(safe-area-inset-top)` keeps the content below it.
        await StatusBar.setOverlaysWebView({ overlay: true });
        devLog('[NativeStatusBar] Configured for native platform');
    } catch (err) {
        // Non-fatal: web builds and platforms without the plugin continue.
        console.warn('[NativeStatusBar] Not configured:', err);
    }
};
