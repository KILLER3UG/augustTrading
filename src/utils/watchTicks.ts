import { TradeAnalysis } from '../types';
import { parsePriceNear, readPrice } from './parsePrice';
import { formatLevel } from './verdictLevels';

/** Whether two prices can belong to one coin. "BTC loses 82,000" on a SOL plan
 *  is nowhere near SOL. False when either is not a number. */
const sameCoin = (a: number, b: number): boolean => a <= b * 2 && b <= a * 2;

export const describeWatchTick = (
    analysis: TradeAnalysis,
    price: number,
    previousPrice?: number,
): { kind: 'price' | 'invalidation'; detail: string } | null => {
    if (!Number.isFinite(price) || price <= 0) return null;
    const px = formatLevel(price);
    const entry = readPrice(analysis.entryPoints?.[0]?.price || '');
    // The entry, unless its own text was misread.
    const anchor = entry && sameCoin(entry.value, price) ? entry.value : price;
    const invalidationHit = (analysis.invalidationCriteria || []).some(c => {
        const level = parsePriceNear(c.level || '', anchor);
        // Near either one: price may have crashed since the entry, and the
        // entry's own text may have been misread.
        const zone = entry && sameCoin(level, entry.value) ? entry : null;
        if (!zone && !sameCoin(level, price)) return false;
        // Price was already past this one when the plan was made ("Fails to
        // reclaim 84,500" on a Long from 84,200), so passing it says nothing.
        // One inside the entry zone counts once price has left the zone.
        if (analysis.direction === 'Long') return zone ? level <= zone.high && price < Math.min(level, zone.low) : price < level;
        if (analysis.direction === 'Short') return zone ? level >= zone.low && price > Math.max(level, zone.high) : price > level;
        return Math.abs(price - level) / level < 0.001;
    });
    if (invalidationHit) {
        return { kind: 'invalidation', detail: `Price ${px} crossed an invalidation level` };
    }
    if (previousPrice && previousPrice > 0) {
        const move = Math.abs(price - previousPrice) / previousPrice;
        if (move < 0.0025) return null;
        const dir = price > previousPrice ? 'up' : 'down';
        return { kind: 'price', detail: `${px} (${dir} ${(move * 100).toFixed(2)}%)` };
    }
    return { kind: 'price', detail: `Mark ${px}` };
};
