/** Which pane a small window shows: the chart, the chat or the order book. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getActiveUsername } from '../../../utils/activeUser';

/** Under 1024 px. False where the browser cannot tell. */
export const useIsBelowLg = (): boolean => {
    const [below, setBelow] = useState<boolean>(() => {
        try { return !window.matchMedia('(min-width: 1024px)').matches; } catch { return false; }
    });
    useEffect(() => {
        let mql: MediaQueryList;
        try { mql = window.matchMedia('(min-width: 1024px)'); } catch { return; }
        const onChange = (): void => setBelow(!mql.matches);
        onChange();
        mql.addEventListener('change', onChange);
        return () => { mql.removeEventListener('change', onChange); };
    }, []);
    return below;
};

/** Saved per user. All three panes stay mounted, and two are hidden. */
export type TradeMode = 'chart' | 'ai' | 'book';
export const TRADE_MODES: readonly TradeMode[] = ['chart', 'ai', 'book'];
const TRADE_MODE_KEY = 'august_trade_mode_v1';
const tradeModeKey = (): string => `${TRADE_MODE_KEY}_${getActiveUsername()}`;
const readTradeMode = (): TradeMode => {
    try {
        const m = localStorage.getItem(tradeModeKey());
        return TRADE_MODES.includes(m as TradeMode) ? (m as TradeMode) : 'chart';
    } catch { return 'chart'; }
};
const writeTradeMode = (m: TradeMode): void => {
    try { localStorage.setItem(tradeModeKey(), m); } catch { /* private mode */ }
};

export const useTradeMode = (activeUsername: string | undefined): { mode: TradeMode; pickMode: (mode: TradeMode) => void } => {
    const [mode, setMode] = useState<TradeMode>(readTradeMode);
    const pickMode = useCallback((m: TradeMode): void => {
        setMode(m);
        writeTradeMode(m);
    }, []);
    // Each user has their own.
    const prevModeUserRef = useRef<string | undefined>(activeUsername);
    useEffect(() => {
        if (prevModeUserRef.current === activeUsername) return;
        prevModeUserRef.current = activeUsername;
        setMode(readTradeMode());
    }, [activeUsername]);
    return { mode, pickMode };
};
