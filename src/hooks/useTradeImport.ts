import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade } from '../types';

/**
 * Exchange CSV fills arrive as real journal rows: append by fingerprint, then
 * rebuild the model-performance ledger from the same canonical list. Lifted
 * out of `App` (O-105) unchanged.
 */
export function useTradeImport(
    loggedTradesRef: { current: LoggedTrade[] },
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>,
) {
    return useCallback(async (rows: LoggedTrade[]): Promise<void> => {
        const seen = new Set(loggedTradesRef.current.map(t => t.id));
        // The set grows as rows are accepted: two identical rows inside one
        // imported file are one trade, not a duplicate key in the journal.
        const fresh = rows.filter(row => {
            if (seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
        });
        if (fresh.length === 0) return;
        const next = [...fresh, ...loggedTradesRef.current];
        loggedTradesRef.current = next;
        setLoggedTrades(next);
        try {
            const { syncFromTradeLog } = await import('../services/backtesting/ModelPerformanceService');
            syncFromTradeLog(next);
        } catch { /* the journal write already landed; ledger rebuild is best-effort */ }
    }, [loggedTradesRef, setLoggedTrades]);
}
