import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade } from '../types';
import { registerPaperJournalSink, getPaperSettlements, startPaperTickMonitor } from '../services/paper/PaperBrokerService';
import { mergePaperSettlements } from '../services/paper/paperJournal';
import type { PaperSettledTrade } from '../services/paper/paperCore';

/**
 * Pass 3: the paper broker's closed ledger is the AUTHORITATIVE copy; the
 * Trade Log receives each settlement through this one bridge. Replay the
 * ledger on mount/username change (a close that happened while no surface was
 * mounted still lands), then merge live settlements as they settle.
 * `mergePaperSettlements` is idempotent, so a replay can never duplicate.
 * Lifted out of `App` (O-105) unchanged.
 */
export function usePaperJournalBridge(
    activeUsername: string | null | undefined,
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>,
): void {
    useEffect(() => {
        if (!activeUsername) return undefined;
        let alive = true;
        const merge = (settlements: PaperSettledTrade[]) => {
            if (!alive || settlements.length === 0) return;
            setLoggedTrades(prev => mergePaperSettlements(prev, settlements));
        };
        registerPaperJournalSink(merge);
        // The monitor settles SL/TP/liquidation and accrues funding against
        // live public marks — the mechanics the deterministic core pins are
        // the ones the running app actually exercises.
        const stopMonitor = startPaperTickMonitor();
        getPaperSettlements(activeUsername)
            // Always run once on mount even when the broker ledger is empty
            // (e.g. after a paper reset) so already-saved paper rows still
            // backfill missing `analysis.rrRatio`; `mergePaperSettlements`
            // returns `prev` unchanged when nothing updates.
            .then(settlements => {
                if (!alive) return;
                setLoggedTrades(prev => mergePaperSettlements(prev, settlements));
            })
            .catch(() => { /* an unreadable paper ledger must not break the journal */ });
        return () => { alive = false; stopMonitor(); };
    // setLoggedTrades is a useState setter, so listing it never re-runs this.
    }, [activeUsername, setLoggedTrades]);
}
