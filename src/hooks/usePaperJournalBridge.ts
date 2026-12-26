import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade } from '../types';
import {
    getPaperAccount,
    registerPaperJournalSink,
    startPaperTickMonitor,
    subscribePaperAccount,
} from '../services/paper/PaperBrokerService';
import { mergePaperSettlements } from '../services/paper/paperJournal';
import type { PaperAccount, PaperSettledTrade } from '../services/paper/paperCore';

/**
 * Pass 3: the paper broker's closed ledger is the AUTHORITATIVE copy; the
 * Trade Log receives each position's settlements through this one bridge.
 * Replays the account on mount/username change (including open position IDs so
 * partial closes stay Open/Pending instead of inflating W/L counts) and keeps
 * in sync on every account mutation. `mergePaperSettlements` returns `prev`
 * unchanged when nothing differs, so no-op replays trigger zero re-renders.
 */
export function usePaperJournalBridge(
    activeUsername: string | null | undefined,
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>,
): void {
    useEffect(() => {
        if (!activeUsername) return undefined;
        let alive = true;
        const syncAccount = (account: PaperAccount) => {
            if (!alive) return;
            const openIds = new Set(account.positions.map(p => p.id));
            setLoggedTrades(prev => mergePaperSettlements(prev, account.closedTrades, openIds));
        };
        const mergeLive = (settlements: PaperSettledTrade[]) => {
            if (!alive || settlements.length === 0) return;
            void getPaperAccount(activeUsername)
                .then(syncAccount)
                .catch(() => {
                    if (alive) setLoggedTrades(prev => mergePaperSettlements(prev, settlements));
                });
        };
        const unregSink = registerPaperJournalSink(mergeLive);
        let unregReal: (() => void) | null = null;
        void import('../services/exchange/ExchangeService')
            .then(({ registerRealOrderJournalSink }) => {
                if (!alive) return;
                unregReal = registerRealOrderJournalSink(trade => {
                    if (!alive) return;
                    setLoggedTrades(prev => (prev.some(t => t.id === trade.id) ? prev : [trade, ...prev]));
                });
            })
            .catch(() => { /* optional exchange journal bridge */ });
        const unsubAccount = subscribePaperAccount(syncAccount);
        const stopMonitor = startPaperTickMonitor();
        getPaperAccount(activeUsername)
            .then(syncAccount)
            .catch(() => { /* an unreadable paper ledger must not break the journal */ });
        return () => {
            alive = false;
            unregSink();
            unregReal?.();
            unsubAccount();
            stopMonitor();
        };
    // setLoggedTrades is a useState setter, so listing it never re-runs this.
    }, [activeUsername, setLoggedTrades]);
}
