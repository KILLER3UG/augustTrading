/**
 * useTradeRecords — the trader's trade records, live. It also completes them:
 * how far price ran while a finished trade was open is read once from public
 * candles and saved with the trade, so it is still there when the candles are not.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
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

export const useTradeRecords = (username: string, trades: readonly LoggedTrade[]): TradeRecordsView => {
    const [account, setAccount] = useState<PaperAccount | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let alive = true;
        setAccount(null); // another profile's trades are not these
        setLoading(true);
        const tried = new Set<string>();
        const complete = async (next: PaperAccount): Promise<void> => {
            for (const trade of tradesWithoutMove(next)) {
                if (tried.has(trade.positionId)) continue;
                tried.add(trade.positionId);
                const move = await readPriceMove(trade.exits).catch(() => null);
                if (!alive || !move) continue;
                await submitPaperOrder({ action: 'annotate', position_id: trade.positionId, notes: { move } }, { username });
            }
        };
        const show = (next: PaperAccount): void => {
            if (!alive) return;
            setAccount(next);
            setLoading(false);
            void complete(next).catch(() => { /* asked again next time the page opens */ });
        };
        const unsubscribe = subscribePaperAccount(show);
        void getPaperAccount(username).then(show).catch(() => { if (alive) setLoading(false); });
        return () => { alive = false; unsubscribe(); };
    }, [username]);

    const records = useMemo(() => buildTradeRecords(account, trades), [account, trades]);
    const write = useCallback(async (record: TradeRecord, notes: { strategy?: string; lesson?: string }): Promise<string | null> => {
        const receipt = await submitPaperOrder({ action: 'annotate', position_id: record.id, notes }, { username });
        return receipt.ok ? null : receipt.reason ?? 'It was not saved. Try again.';
    }, [username]);
    return { records, loading, write };
};
