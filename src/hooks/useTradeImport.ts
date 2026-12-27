import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade } from '../types';

/** Adds trades from an exchange's CSV file to the journal and works out the results per model again. */
export function useTradeImport(
    loggedTradesRef: { current: LoggedTrade[] },
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>,
) {
    return useCallback(async (rows: LoggedTrade[]): Promise<void> => {
        const seen = new Set(loggedTradesRef.current.map(t => t.id));
        // Also compared with the rows before, because a file can have the same trade twice.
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
