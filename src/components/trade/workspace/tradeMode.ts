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

export const useTradeMode = (
    modeRequest: { mode: TradeMode; n: number } | undefined,
    activeUsername: string | undefined,
    onTradeModeChange: ((mode: TradeMode) => void) | undefined,
): { mode: TradeMode; pickMode: (mode: TradeMode) => void } => {
    const [mode, setMode] = useState<TradeMode>(readTradeMode);
    const applyMode = useCallback((m: TradeMode): void => {
        setMode(m);
        writeTradeMode(m);
    }, []);
    const pickMode = useCallback((m: TradeMode): void => {
        applyMode(m);
        onTradeModeChange?.(m);
    }, [applyMode, onTradeModeChange]);
    // App asks for a mode with a new number each time.
    const lastModeReqNRef = useRef<number | undefined>(undefined);
    useEffect(() => {
        if (!modeRequest) { lastModeReqNRef.current = undefined; return; }
        if (lastModeReqNRef.current === modeRequest.n) return;
        lastModeReqNRef.current = modeRequest.n;
        // Do not report it back, or App would ask again for ever.
        applyMode(modeRequest.mode);
    }, [modeRequest, applyMode]);
    // Each user has their own.
    const prevModeUserRef = useRef<string | undefined>(activeUsername);
    useEffect(() => {
        if (prevModeUserRef.current === activeUsername) return;
        prevModeUserRef.current = activeUsername;
        setMode(readTradeMode());
    }, [activeUsername]);
    return { mode, pickMode };
};
