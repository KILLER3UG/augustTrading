import React from 'react';
import { useAutoUpdate } from '../../hooks/useAutoUpdate';

import { SurfaceTitle } from '../ui/SurfaceTitle';
/**
 * Covers the window while an update is installed, after the trader clicked "Restart to update". Everything before that
 * is in `UpdateButton` and in Settings.
 */

const prefersReducedMotion = (): boolean => {
    try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
        return false;
    }
};

/** The splash's 7-bar candle row — pure decoration, layout is CSS. */
const CandleRow: React.FC = () => (
    <div className="splash-candles" aria-hidden="true">
        <i /><i /><i /><i /><i /><i /><i />
    </div>
);

const UpdateOverlay: React.FC = () => {
    const { isElectron, updateStatus, quitNow } = useAutoUpdate();
    const { status, version } = updateStatus;

    // Shows the animation, then lets the app quit. Without animations almost at once.
    React.useEffect(() => {
        if (!isElectron || status !== 'installing') return;
        const holdMs = prefersReducedMotion() ? 300 : 1900;
        const timer = window.setTimeout(() => quitNow(), holdMs);
        return () => window.clearTimeout(timer);
    }, [isElectron, status, quitNow]);

    if (!isElectron || status !== 'installing') {
        return null;
    }

    return (
        <div
            className="fixed inset-0 z-update flex items-center justify-center bg-surface-page animate-fade-in"
            role="dialog"
            aria-modal="true"
            aria-live="assertive"
            aria-label="Restarting to install application update"
        >
            <div className="relative mx-4 w-full max-w-md overflow-hidden rounded-bubble border border-hairline bg-surface-panel p-8 shadow-elevated">
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-24 left-1/2 h-64 w-64 -translate-x-1/2 rounded-full"
                    style={{ background: 'radial-gradient(closest-side, rgba(255, 255, 255, 0.06), transparent 70%)' }}
                />
                <div className="update-phase animate-fade-in">
                    <span className="splash-wordmark mb-1 block">August Trading</span>
                    <CandleRow />
                    <SurfaceTitle size="dialog" className="mt-6">
                        Restarting with v{version}
                    </SurfaceTitle>
                    <div className="update-status mt-4">
                        <span>Installing the update…</span>
                        <span>Preparing your session…</span>
                        <span>Relaunching August Trading…</span>
                    </div>
                    <p className="mt-4 text-ui-sm text-zinc-600">This takes a moment — see you right after.</p>
                </div>
            </div>
        </div>
    );
};

export default UpdateOverlay;
