import React, { useEffect, useState } from 'react';
import { TAURI_INTERNALS_KEY } from '../../bridge/tauriBridge';
import { TONE } from '../../utils/runStatus';

/**
 * The window's own caption buttons, drawn in the title bar.
 *
 * The Tauri window runs without native decorations (`decorations: false`),
 * so the app row IS the title bar, as in Claude and Codex desktop: one 36px
 * row, no second native strip above it. These buttons replace the native
 * ones. Close goes through `close()`, which raises the same close-requested
 * event the native button did, so "hide to tray while Agent access is on"
 * still applies. The Tauri window API is loaded on first use, never in the
 * entry chunk, and the component renders nothing outside the desktop shell.
 */
const isTauri = (): boolean => typeof window !== 'undefined' && TAURI_INTERNALS_KEY in window;

const currentWindow = async () => (await import('@tauri-apps/api/window')).getCurrentWindow();

const BASE = 'flex h-9 w-[46px] items-center justify-center text-zinc-400 transition-colors '
    + 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400';
const BUTTON = `${BASE} hover:bg-white/[0.08] hover:text-zinc-100`;
/** Close is the one destructive caption button: the negative tone's hover. */
const CLOSE = `${BASE} ${TONE.negative.hoverStrongSurface} ${TONE.negative.hoverSoftText}`;

const Glyph: React.FC<{ d: string }> = ({ d }) => (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1">
        <path d={d} />
    </svg>
);

const WindowControls: React.FC = () => {
    const [maximized, setMaximized] = useState(false);

    useEffect(() => {
        if (!isTauri()) return undefined;
        let unlisten: (() => void) | undefined;
        let live = true;
        void (async () => {
            const win = await currentWindow();
            const sync = async () => { const m = await win.isMaximized(); if (live) setMaximized(m); };
            await sync();
            unlisten = await win.onResized(() => { void sync(); });
        })().catch(() => { /* a window that cannot report its state keeps the maximize glyph */ });
        return () => { live = false; unlisten?.(); };
    }, []);

    if (!isTauri()) return null;

    return (
        <div data-testid="window-controls" className="titlebar-no-drag flex h-9 shrink-0 items-stretch self-start">
            <button type="button" aria-label="Minimize" title="Minimize" className={BUTTON}
                onClick={() => { void currentWindow().then(w => w.minimize()); }}>
                <Glyph d="M0 5.5h10" />
            </button>
            <button type="button" aria-label={maximized ? 'Restore' : 'Maximize'} title={maximized ? 'Restore' : 'Maximize'}
                className={BUTTON} onClick={() => { void currentWindow().then(w => w.toggleMaximize()); }}>
                <Glyph d={maximized ? 'M2.5 2.5V.5h7v7h-2M.5 2.5h7v7h-7z' : 'M.5.5h9v9h-9z'} />
            </button>
            <button type="button" aria-label="Close" title="Close"
                className={CLOSE}
                onClick={() => { void currentWindow().then(w => w.close()); }}>
                <Glyph d="M.5.5l9 9M9.5.5l-9 9" />
            </button>
        </div>
    );
};

export default React.memo(WindowControls);
