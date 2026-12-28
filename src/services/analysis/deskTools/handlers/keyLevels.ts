import { priceDecimals } from '../../../../utils/formatters';
import { fetchFuturesOHLCV } from '../../MarketDataService';
import { calculateEnhancedKeyLevels, calculateVWAP } from '../../TechnicalAnalysisService';
import { importMarketTools } from '../internal';
import { MIN_STUDY_CANDLES, STUDY_CANDLES, isMainFibLevel, studyIntervalOf } from './studyWindow';

const LEVELS_PER_SIDE = 4;
/** Prices closer together than this share, 0.05%, are one level. */
const SAME_LEVEL = 0.0005;

interface LevelRow {
    label: string;
    price: number;
    side: 'support' | 'resistance' | 'vwap';
    sources: string[];
    /** In percent. */
    strength: number;
    touches: number;
}

/**
 * Support, resistance and VWAP, with the finished `key-levels` block that August shows as a card. The model copies the
 * block and never types a price itself, so the card only has computed prices.
 */
export async function runKeyLevels(symbol: string, interval: string): Promise<string> {
    const tf = studyIntervalOf(interval);
    const klines = await fetchFuturesOHLCV(symbol, tf, STUDY_CANDLES);
    if (!klines || klines.length < MIN_STUDY_CANDLES) {
        return JSON.stringify({
            symbol,
            interval: tf,
            error: `not enough candles (${klines?.length ?? 0}) to compute key levels — the feed returned too little history; retry once, or grade without the levels rather than inferring them`,
        });
    }
    const enhanced = calculateEnhancedKeyLevels(klines, tf);
    const vwap = calculateVWAP(klines);
    const mark = klines[klines.length - 1].close;
    const roundPrice = (n: number): number => Number(n.toFixed(Math.abs(n) >= 100 ? 2 : Math.max(6, priceDecimals(n))));
    const distancePct = (price: number): number => Number((((price - mark) / mark) * 100).toFixed(2));

    const rows: LevelRow[] = [];
    const add = (price: number, side: LevelRow['side'], source: string, strength: number, touches: number): void => {
        if (!Number.isFinite(price) || price <= 0) return;
        // A pivot can also be a Fibonacci level and a round number. That is one level with several sources.
        const near = rows.find(r => Math.abs(r.price - price) / price < SAME_LEVEL);
        if (near) {
            if (!near.sources.includes(source)) near.sources.push(source);
            near.strength = Math.max(near.strength, strength);
            near.touches = Math.max(near.touches, touches);
            return;
        }
        rows.push({ label: '', price: roundPrice(price), side, sources: [source], strength: Math.round(strength), touches });
    };
    if (Number.isFinite(vwap.vwap) && vwap.vwap > 0) add(vwap.vwap, 'vwap', 'vwap', 70, 0);
    for (const l of enhanced.support) add(l.price, 'support', l.source, l.strength, l.touchCount);
    for (const l of enhanced.resistance) add(l.price, 'resistance', l.source, l.strength, l.touchCount);

    // R1 and S1 are the ones nearest to the price, not the strongest.
    const resistance = rows.filter(r => r.side === 'resistance').sort((a, b) => a.price - b.price).slice(0, LEVELS_PER_SIDE);
    const support = rows.filter(r => r.side === 'support').sort((a, b) => b.price - a.price).slice(0, LEVELS_PER_SIDE);
    const vwapRow = rows.find(r => r.side === 'vwap');
    resistance.forEach((r, i) => { r.label = `R${i + 1}`; });
    support.forEach((r, i) => { r.label = `S${i + 1}`; });
    if (vwapRow) vwapRow.label = 'VWAP';
    const publishRows = [...resistance, ...(vwapRow ? [vwapRow] : []), ...support];
    const describe = (r: LevelRow) => ({
        price: r.price, sources: r.sources, strength: r.strength, touches: r.touches,
        distancePct: distancePct(r.price),
    });
    const contextFor = (r: LevelRow): string => {
        const touches = r.touches > 1 ? `, ${r.touches} touches` : '';
        return `${r.sources.join(' + ')}, ${r.strength}%${touches}`.slice(0, 140);
    };
    const block = publishRows.length > 0
        ? ['```key-levels', ...publishRows.map(r => `${r.label} | ${r.price} | ${contextFor(r)}`), '```'].join('\n')
        : '';
    const out = {
        symbol,
        interval: tf,
        checkedAt: new Date().toISOString(),
        data_quality: { available: true, bars_used: klines.length, venue: 'binance-usdtm-futures' },
        bars: klines.length,
        mark: roundPrice(mark),
        // Highs and lows of the day, week, month and session. To quote in the answer; the card leaves them out.
        session_levels: await (await importMarketTools()).buildSessionLevels(symbol).catch(() => null),
        resistance: resistance.map(describe),
        support: support.map(describe),
        vwap: Number.isFinite(vwap.vwap) && vwap.vwap > 0
            ? { price: roundPrice(vwap.vwap), anchor: vwap.anchor, position: vwap.pricePosition }
            : null,
        pivots: enhanced.pivotPoints?.daily ?? null,
        fib: (enhanced.fibLevels?.levels ?? [])
            .filter(isMainFibLevel)
            .map(f => ({ ratio: f.ratio, price: roundPrice(f.price) })),
        psychological: enhanced.psychologicalLevels.slice(0, 3).map(roundPrice),
        keyLevelsBlock: block,
        publish: block
            ? 'End your answer with keyLevelsBlock copied VERBATIM (including the fences and in this order) so the app renders the Key Levels card. Do not restate the prices in the fence from memory.'
            : 'No levels could be computed, so publish no key-levels block — say the level scan was empty.',
    };
    return JSON.stringify(out);
}
