/**
 * useTradeRecords — the trader's trade records, live. It also completes legacy
 * rows that predate live tick tracking by reading public candles once and
 * saving them with the trade. Profile switches and slow initial reads are
 * isolated by username and generation so another profile's account never bleeds.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LoggedTrade } from '../types/trade';
import { buildTradeRecords, type TradeRecord } from '../services/journal/tradeRecords';
import { getPaperAccount, submitPaperOrder, subscribePaperAccount } from '../services/paper/PaperBrokerService';
import type { PaperAccount } from '../services/paper/paperCore';
import { readPriceMove, tradesWithoutMove } from '../services/paper/paperPriceMove';

export interface TradeRecordsView {
    records: TradeRecord[];
    loading: boolean;
    /** Saves words to a paper trade; resolves to an error to show, or null. */
    write: (record: TradeRecord, notes: { strategy?: string; lesson?: string }) => Promise<string | null>;
}

export const useTradeRecords = (
    username: string,
    trades: readonly LoggedTrade[],
    enabled = true,
): TradeRecordsView => {
    const [account, setAccount] = useState<PaperAccount | null>(null);
    const [loading, setLoading] = useState(enabled);
    const genRef = useRef(0);

    useEffect(() => {
        if (!enabled) {
            setAccount(null);
            setLoading(false);
            return;
        }
        const myGen = ++genRef.current;
        let alive = true;
        let initialLoaded = false;
        setAccount(null); // another profile's trades are not these
        setLoading(true);
        const tried = new Set<string>();

        const complete = async (next: PaperAccount): Promise<void> => {
            for (const trade of tradesWithoutMove(next)) {
                if (!alive || genRef.current !== myGen) return;
                if (tried.has(trade.positionId)) continue;
                tried.add(trade.positionId);
                const move = await readPriceMove(trade.exits).catch(() => null);
                if (!alive || genRef.current !== myGen || !move) continue;
                await submitPaperOrder({ action: 'annotate', position_id: trade.positionId, notes: { move } }, { username });
            }
        };

        const show = (next: PaperAccount, eventUser?: string): void => {
            if (!alive || genRef.current !== myGen) return;
            if (eventUser !== undefined && eventUser !== username) return;
            initialLoaded = true;
            setAccount(next);
            setLoading(false);
            void complete(next).catch(() => { /* asked again next time the page opens */ });
        };

        const unsubscribe = subscribePaperAccount((next, eventUser) => {
            // Wait for the matching profile or ignore cross-profile broadcasts.
            if (eventUser !== undefined && eventUser !== username) return;
            show(next, eventUser);
        });
        void getPaperAccount(username)
            .then(next => { if (alive && genRef.current === myGen && !initialLoaded) show(next, username); })
            .catch(() => { if (alive && genRef.current === myGen) setLoading(false); });

        return () => { alive = false; unsubscribe(); };
    }, [username, enabled]);

    const records = useMemo(() => (enabled ? buildTradeRecords(account, trades) : []), [enabled, account, trades]);
    const write = useCallback(async (record: TradeRecord, notes: { strategy?: string; lesson?: string }): Promise<string | null> => {
        const receipt = await submitPaperOrder({ action: 'annotate', position_id: record.id, notes }, { username });
        return receipt.ok ? null : receipt.reason ?? 'It was not saved. Try again.';
    }, [username]);
    return { records, loading, write };
};
