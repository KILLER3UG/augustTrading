import type { Kline } from '../../../types';
import { closedCandles, usd } from './candles';

export interface CvdRead {
    /** Buys minus sells, in coins. */
    sessionCvd: number;
    trend: 'rising' | 'falling' | 'flat';
    /** A new high or low in price that the volume doesn't follow. */
    divergences: string[];
}

/** Index of the first candle with the largest value. */
const topIndex = (candles: Kline[], value: (k: Kline) => number): number =>
    candles.reduce((best, k, i) => (value(k) > value(candles[best]) ? i : best), 0);

/** Buy volume minus sell volume over the session. Null when the candles don't carry the buy volume. */
export const computeSessionCvd = (klines: Kline[]): CvdRead | null => {
    const ks = closedCandles(klines);
    if (ks.length < 10 || !ks.every(k => typeof k.takerBuyVolume === 'number')) return null;
    let sum = 0;
    const cvd = ks.map(k => {
        const buys = k.takerBuyVolume!;
        sum += buys - (k.volume - buys);
        return sum;
    });

    // The last quarter against the part before it.
    const turn = cvd[Math.floor(cvd.length * 0.75)];
    const isFlat = Math.abs(sum - turn) < Math.abs(turn - cvd[0]) * 0.1 + 1e-9;

    const divergences: string[] = [];
    /** Only for an extreme among the newest candles, compared with the one before it. */
    const compare = (value: (k: Kline) => number, report: (now: number, earlier: number) => void): void => {
        const now = topIndex(ks, value);
        if (now > ks.length * 0.7) report(now, topIndex(ks.slice(0, now), value));
    };
    compare(k => k.high, (now, earlier) => {
        if (cvd[now] < cvd[earlier]) {
            divergences.push(`bearish CVD div: price new high ${usd(ks[now].high)} but CVD lower than at ${usd(ks[earlier].high)}`);
        }
    });
    compare(k => -k.low, (now, earlier) => {
        if (cvd[now] > cvd[earlier]) {
            divergences.push(`bullish CVD div: price new low ${usd(ks[now].low)} but CVD higher than at ${usd(ks[earlier].low)}`);
        }
    });
    return { sessionCvd: sum, trend: isFlat ? 'flat' : sum > turn ? 'rising' : 'falling', divergences };
};

const shortVolume = (coins: number): string => {
    if (Math.abs(coins) >= 1_000_000) return `${(coins / 1_000_000).toFixed(1)}M`;
    return Math.abs(coins) >= 1000 ? `${(coins / 1000).toFixed(1)}k` : coins.toFixed(0);
};

export const describeCvd = ({ sessionCvd, trend, divergences }: CvdRead): string => {
    const found = divergences.length > 0 ? ` — ${divergences.join('; ')}` : '';
    return `Session CVD ${sessionCvd >= 0 ? '+' : ''}${shortVolume(sessionCvd)} (${trend})${found}`;
};
