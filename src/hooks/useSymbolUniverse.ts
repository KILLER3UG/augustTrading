import { useEffect, useState } from 'react';
import { fetchAllFuturesSymbols, type SymbolMeta } from '../services/analysis/MarketDataService';
import { baseOf } from '../utils/symbol';

/** The coins to choose from when the exchange can't be reached. */
export const FALLBACK_SYMBOLS: SymbolMeta[] = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT', 'XRPUSDT', 'BNBUSDT', 'ADAUSDT', 'AVAXUSDT',
].map(symbol => ({ symbol, baseAsset: baseOf(symbol), lastPrice: 0, changePercent24h: 0, quoteVolume: 0 }));

/** All futures coins, loaded once a minute and shared by all pages. If loading fails, the last list stays. */
export const useSymbolUniverse = (): SymbolMeta[] => {
    const [symbols, setSymbols] = useState<SymbolMeta[]>(FALLBACK_SYMBOLS);

    useEffect(() => {
        let cancelled = false;
        const load = async (): Promise<void> => {
            const all = await fetchAllFuturesSymbols();
            if (!cancelled && all.length > 0) setSymbols(all);
        };
        void load();
        const poll = window.setInterval(() => void load(), 60_000);
        return () => { cancelled = true; window.clearInterval(poll); };
    }, []);

    return symbols;
};
