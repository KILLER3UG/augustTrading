import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade } from '../types';
import type { PaperAccount, PaperSettledTrade } from '../services/paper/paperCore';

/**
 * Pass 3: the paper broker's closed ledger is the AUTHORITATIVE copy; the
 * Trade Log receives each position's settlements through this one bridge.
 * Replays the account on mount/username change (including open position IDs so
 * partial closes stay Open/Pending instead of inflating W/L counts) and keeps
 * in sync on every account mutation. `mergePaperSettlements` returns `prev`
 * unchanged when nothing differs, so no-op replays trigger zero re-renders.
 *
 * Loaded lazily inside `useEffect` so the paper broker and exchange bridges
 * never bloat the initial startup chunk before a profile mounts.
 */
export function usePaperJournalBridge(
    activeUsername: string | null | undefined,
    setLoggedTrades: Dispatch<SetStateAction<LoggedTrade[]>>,
): void {
    useEffect(() => {
        if (!activeUsername) return undefined;
        let alive = true;
        const cleanups: Array<() => void> = [];

        void Promise.all([
            import('../services/paper/PaperBrokerService'),
            import('../services/paper/paperMonitor'),
            import('../services/paper/paperJournal'),
        ]).then(([broker, monitor, journal]) => {
            if (!alive) return;
            const syncAccount = (account: PaperAccount) => {
                if (!alive) return;
                const openIds = new Set(account.positions.map(p => p.id));
                setLoggedTrades(prev => journal.mergePaperSettlements(prev, account.closedTrades, openIds));
                const allSlices = [...account.closedTrades, ...(account.pastTrades ?? [])];
                if (allSlices.length > 0) {
                    const archivedPaper = journal.mergePaperSettlements([], allSlices, openIds);
                    void import('../services/learning/trainingData/trainingArchive')
                        .then(m => m.upsertTrainingRecords(archivedPaper.map(t => m.trainingRecordFromLoggedTrade(t)), activeUsername))
                        .catch(() => {});
                }
            };
            const mergeLive = (settlements: PaperSettledTrade[]) => {
                if (!alive || settlements.length === 0) return;
                void broker.getPaperAccount(activeUsername)
                    .then(syncAccount)
                    .catch(() => {
                        if (alive) setLoggedTrades(prev => journal.mergePaperSettlements(prev, settlements));
                    });
            };
            cleanups.push(broker.registerPaperJournalSink(mergeLive));
            cleanups.push(broker.subscribePaperAccount(syncAccount));
            cleanups.push(monitor.startPaperTickMonitor());
            broker.getPaperAccount(activeUsername)
                .then(syncAccount)
                .catch(() => { /* an unreadable paper ledger must not break the journal */ });
        }).catch(() => { /* optional paper journal bridge */ });

        void Promise.all([import('../services/exchange/ExchangeService'), import('../services/exchange/realTradeLog')])
            .then(([{ registerRealOrderJournalSink }, { mergeExchangeTrade }]) => {
                if (!alive) return;
                cleanups.push(registerRealOrderJournalSink(trade => {
                    if (!alive) return;
                    setLoggedTrades(prev => mergeExchangeTrade(prev, trade));
                }));
            })
            .catch(() => { /* optional exchange journal bridge */ });

        return () => {
            alive = false;
            for (const fn of cleanups) fn();
        };
    // setLoggedTrades is a useState setter, so listing it never re-runs this.
    }, [activeUsername, setLoggedTrades]);
}
