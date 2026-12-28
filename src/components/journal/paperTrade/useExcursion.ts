import { useEffect, useState } from 'react';
import type { LoggedTrade } from '../../../types';
import { fetchKlines } from '../../../services/analysis/KlineService';
import {
    computePaperExcursion,
    measureCandleExcursion,
    selectCandleWindowInterval,
    type PaperExcursionSummary,
} from '../../../services/paper/paperExcursion';

interface Excursion {
    /** The best and worst price while the trade was open. */
    excursion: PaperExcursionSummary | null;
    isLoading: boolean;
}

/** From the live prices saved with the trade, else from candles. Older trades have no saved prices. */
export function useExcursion(trade: LoggedTrade): Excursion {
    const { paper } = trade;
    const fromTicks = paper ? computePaperExcursion(trade) : null;
    const hasTicks = fromTicks !== null;
    const [fromCandles, setFromCandles] = useState<PaperExcursionSummary | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const symbol = trade.analysis?.coinName?.trim() || '';
    const { openedAt, closedAt, entryPrice, stopLoss, side } = paper ?? {};
    // As text, because a new list at every render would load the candles again.
    const exitPricesKey = paper ? (trade.paperExits?.length ? trade.paperExits : [paper]).map(e => e.exitPrice).join(',') : '';

    useEffect(() => {
        setFromCandles(null);
        setIsLoading(false);
        if (!exitPricesKey || hasTicks || typeof window === 'undefined') return undefined;
        const plan = openedAt !== undefined ? selectCandleWindowInterval(openedAt) : null;
        if (!symbol || symbol === 'Unknown' || !plan || openedAt === undefined || closedAt === undefined || entryPrice === undefined || !side) {
            return undefined;
        }
        let alive = true;
        setIsLoading(true);
        const exitPrices = exitPricesKey.split(',').map(Number).filter(n => Number.isFinite(n) && n > 0);
        fetchKlines(symbol, plan.interval, plan.limit)
            .then(candles => {
                if (!alive) return;
                setFromCandles(measureCandleExcursion({
                    side,
                    entryPrice,
                    exitPrices,
                    stopLoss,
                    openedAt,
                    closedAt,
                    barMs: plan.barMs,
                    interval: plan.interval,
                    candles,
                }));
                setIsLoading(false);
            })
            .catch(() => {
                if (alive) setIsLoading(false);
            });
        return () => { alive = false; };
    }, [trade.id, hasTicks, symbol, openedAt, closedAt, entryPrice, stopLoss, side, exitPricesKey]);

    return { excursion: fromTicks ?? fromCandles, isLoading };
}
