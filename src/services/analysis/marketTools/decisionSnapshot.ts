import { normalizeSymbol } from '../MarketDataService';
import { regimeRead } from '../../market/regimeCore';
import { UTC_DAY_MS, utcDayStart } from '../../market/sessionConvention';
import { atr14 } from '../../market/structure/candles';
import { computeVwap } from '../../market/vwapCore';
import { recordCachedRegime, resolveDirectionalRegimeLabel } from '../../trade/scopedRulesRuntime';
import { fetchRecentCandles } from './closedCandles';

/** The market at the moment a trade was proposed. The trade card, the journal and the training data share it. */
interface DecisionSnapshot {
    regimeId: string | null;
    regimeText: string | null;
    atr: number | null;
    atrTf: string;
    prevDayHigh: number | null;
    prevDayLow: number | null;
    /** Over the last 24 hours, not since the start of the UTC day. */
    sessionVwap: number | null;
    capturedAt: string;
}

/** Null when anything is missing. The card then shows dashes. */
export const buildDecisionSnapshot = async (symbolInput: string, asofMs: number = Date.now()): Promise<DecisionSnapshot | null> => {
    const symbol = normalizeSymbol(symbolInput);
    try {
        const candles = await fetchRecentCandles(symbol, '1h', 100, asofMs);
        const atr = atr14(candles);
        if (candles.length < 30 || !(atr > 0)) return null;
        const regime = regimeRead(candles);
        if (regime) recordCachedRegime(symbol, resolveDirectionalRegimeLabel(candles, regime.direction), asofMs);
        const day = utcDayStart(asofMs);
        const yesterday = candles.filter(c => c.time >= day - UTC_DAY_MS && c.time < day);
        const isKnown = yesterday.length >= 4;
        return {
            regimeId: regime ? `${regime.direction}:${regime.volatility}` : null,
            regimeText: regime
                ? `${regime.direction} / ${regime.volatility} volatility (ADX ${regime.directionStrength}, dwell ${regime.dwell})`
                : null,
            atr,
            atrTf: '1h',
            prevDayHigh: isKnown ? Math.max(...yesterday.map(c => c.high)) : null,
            prevDayLow: isKnown ? Math.min(...yesterday.map(c => c.low)) : null,
            sessionVwap: computeVwap(candles.slice(-24))?.vwap ?? null,
            capturedAt: new Date(asofMs).toISOString(),
        };
    } catch {
        return null;
    }
};
