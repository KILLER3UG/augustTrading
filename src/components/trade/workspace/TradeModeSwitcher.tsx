/** Chart, AI or Book, on a small window. */

import React, { useLayoutEffect, useRef, useState } from 'react';
import { TRADE_MODES, type TradeMode } from './tradeMode';

const TradeModeSwitcher: React.FC<{ mode: TradeMode; onPick: (mode: TradeMode) => void }> = ({ mode, onPick }) => {
    // The highlight slides between the tabs, so its place is measured. Width 0 hides it until then.
    const switcherRef = useRef<HTMLDivElement>(null);
    const modeTabRefs = useRef<Partial<Record<TradeMode, HTMLButtonElement | null>>>({});
    const [thumb, setThumb] = useState<{ left: number; width: number }>({ left: 0, width: 0 });
    useLayoutEffect(() => {
        const measure = (): void => {
            const tab = modeTabRefs.current[mode];
            const box = switcherRef.current;
            if (!tab || !box) return;
            const a = tab.getBoundingClientRect();
            const b = box.getBoundingClientRect();
            // `left` counts from inside the border, and the measured box includes it.
            setThumb({ left: a.left - b.left - box.clientLeft, width: a.width });
        };
        measure();
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
    }, [mode]);
    // Arrow keys move between tabs and select, as `role="tablist"` promises.
    const stepMode = (delta: number): void => {
        const at = TRADE_MODES.indexOf(mode);
        const next = TRADE_MODES[(at + delta + TRADE_MODES.length) % TRADE_MODES.length];
        onPick(next);
        modeTabRefs.current[next]?.focus();
    };
    const jumpMode = (edge: 'first' | 'last'): void => {
        const next = edge === 'first' ? TRADE_MODES[0] : TRADE_MODES[TRADE_MODES.length - 1];
        onPick(next);
        modeTabRefs.current[next]?.focus();
    };
    return (
        <div
            ref={switcherRef}
            role="tablist"
            aria-label="Analyze surface mode"
            onKeyDown={(e) => {
                if (e.key === 'ArrowRight') { e.preventDefault(); stepMode(1); }
                else if (e.key === 'ArrowLeft') { e.preventDefault(); stepMode(-1); }
                else if (e.key === 'Home') { e.preventDefault(); jumpMode('first'); }
                else if (e.key === 'End') { e.preventDefault(); jumpMode('last'); }
            }}
            data-testid="trade-mode-switcher"
            className="relative flex shrink-0 items-center self-start rounded-full bg-zinc-800/60 p-1 ml-3 mb-1"
        >
            {thumb.width > 0 && (
                <span
                    aria-hidden="true"
                    className="seg-thumb"
                    style={{ transform: `translate3d(${thumb.left}px, 0, 0)`, width: thumb.width }}
                />
            )}
            {TRADE_MODES.map(m => (
                <button
                    key={m}
                    ref={el => { modeTabRefs.current[m] = el; }}
                    type="button"
                    role="tab"
                    aria-selected={mode === m}
                    tabIndex={mode === m ? 0 : -1}
                    data-testid={`trade-mode-${m}`}
                    onClick={() => onPick(m)}
                    className={`relative z-10 rounded-full px-4 py-1 text-ui-dense font-medium transition-colors duration-150 ease-[var(--ease-snappy)] active:scale-[0.97] ${
                        mode === m ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                >
                    {m === 'chart' ? 'Chart' : m === 'ai' ? 'AI' : 'Book'}
                </button>
            ))}
        </div>
    );
};

export default TradeModeSwitcher;
