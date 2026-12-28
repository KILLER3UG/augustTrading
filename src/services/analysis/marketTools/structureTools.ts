import { normalizeSymbol } from '../MarketDataService';
import { microMeasuringGaps, readImbalances } from '../../market/imbalanceCore';
import { atr14 } from '../../market/structure/candles';
import { activeSwingFib, barCountPullback, compositeCandle, insideClusters, readStructure } from '../../market/swingStructureCore';
import { readWyckoff } from '../../market/wyckoffCore';
import { readRangeState, readSrZones } from '../../market/zonesCore';
import type { Kline } from '../../../types/message';
import { fetchRecentCandles } from './closedCandles';
import { readLiquidityLevels } from './liquidityLevels';
import { answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, roundPrice, type EvidenceLevel, type ToolCall } from './toolAnswer';

/** The shape of the chart: `swing_structure`, `liquidity`, `imbalances`, `sr_zones` and `wyckoff_events`. */

interface StructureTool {
    bars: number;
    evidence: EvidenceLevel;
    note?: string;
    read: (call: ToolCall, candles: Kline[], atr: number) => string;
}

const lastClose = (candles: Kline[]): number => candles[candles.length - 1].close;

const swingStructure = (call: ToolCall, candles: Kline[], atr: number): string => {
    const structure = candles.length >= 12 ? readStructure(candles) : null;
    if (!structure || !(atr > 0)) {
        return refuse(call, candles.length, `need ≥12 closed candles with pivotable swings on ${call.tf}`);
    }
    const last = lastClose(candles);
    const { lastBreak } = structure;
    const fib = activeSwingFib(candles, atr);
    const pullback = barCountPullback(candles);
    const clusters = insideClusters(candles);
    return answer(call, candles.length, {
        params: { k: 2 },
        values: {
            trend: structure.trend,
            bar_count: pullback,
            composite_candle: { two_bar: compositeCandle(candles, 2), three_bar: compositeCandle(candles, 3) },
            inside_cluster: clusters.length > 0 ? clusters : null,
            swing_labels: structure.labels.slice(-6).map(({ tag, swing }) => ({
                tag, price: roundPrice(swing.price), kind: swing.kind, time: swing.time,
                distance_atr: atrsBetween(last, swing.price, atr),
            })),
            last_break: lastBreak && { kind: lastBreak.kind, direction: lastBreak.direction, level: roundPrice(lastBreak.level) },
            fib: fib && {
                direction: fib.direction,
                from: roundPrice(fib.from.price), to: roundPrice(fib.to.price),
                levels: fib.levels.map(l => ({ ratio: l.ratio, kind: l.kind, price: roundPrice(l.price), confluence: l.confluence })),
                tolerance_atr: fib.toleranceAtr,
            },
        },
        distancesAtr: lastBreak ? { last_break_level: atrsBetween(last, lastBreak.level, atr) } : {},
        summary: [
            `${structure.trend} on ${call.tf}`,
            lastBreak && `last ${lastBreak.kind} ${lastBreak.direction} through ${roundPrice(lastBreak.level)}`,
            fib && `fib from the ${fib.direction} swing, best confluence ${Math.max(...fib.levels.map(l => l.confluence))}`,
            pullback && `${pullback.label} pullback count`,
            clusters.length > 0 && `${clusters.map(c => c.kind).join('/')} cluster`,
        ].filter(Boolean).join('; '),
    });
};

const liquidity = (call: ToolCall, candles: Kline[], atr: number): string => {
    if (candles.length < 60 || !(atr > 0)) return refuse(call, candles.length, `need ≥60 closed candles on ${call.tf}`);
    const last = lastClose(candles);
    const { equalLevels, sweeps } = readLiquidityLevels(candles, atr);
    const untested = (readStructure(candles)?.swings ?? [])
        .filter(s => !candles.some(c => c.time > s.time && (s.kind === 'high' ? c.high >= s.price : c.low <= s.price)))
        .slice(-6)
        .map(s => ({
            kind: s.kind, price: roundPrice(s.price), time: s.time, distance_atr: atrsBetween(last, s.price, atr),
        }));
    const nearest = (kind: 'high' | 'low') => {
        const [first] = untested.filter(u => u.kind === kind).sort((a, b) => (kind === 'high' ? a.price - b.price : b.price - a.price));
        return first ? { price: first.price, distance_atr: first.distance_atr } : null;
    };
    const above = nearest('high');
    const below = nearest('low');
    return answer(call, candles.length, {
        values: {
            reference: roundPrice(last),
            equal_highs_lows: equalLevels.slice(0, 4).map(({ price, touches }) => ({
                price: roundPrice(price), touches,
                distance_atr: atrsBetween(last, price, atr),
                side: price >= last ? 'above' : 'below',
            })),
            sweeps: sweeps.slice(0, 4).map(s => ({
                side: s.side, level: roundPrice(s.level), status: s.status, reclaimed: s.reclaimed, bars_elapsed: s.barsElapsed,
            })),
            untested_swings: untested,
            next_opposing_liquidity: { above, below },
        },
        distancesAtr: {
            ...(above ? { next_liquidity_above: above.distance_atr } : {}),
            ...(below ? { next_liquidity_below: below.distance_atr } : {}),
        },
        summary: `${equalLevels.length} equal-level pool(s), ${sweeps.length} sweep candidate(s), ${untested.length} untested swing extreme(s)`,
    });
};

const imbalances = (call: ToolCall, candles: Kline[], atr: number): string => {
    const gaps = candles.length >= 10 && atr > 0 ? readImbalances(candles, atr) : null;
    if (!gaps) return refuse(call, candles.length, 'need ≥10 closed candles and a measurable ATR');
    const last = lastClose(candles);
    const microGaps = microMeasuringGaps(candles);
    const unfilled = gaps.filter(g => g.fill !== 'filled').length;
    return answer(call, candles.length, {
        values: {
            gaps: gaps.map(g => ({
                direction: g.direction, top: roundPrice(g.top), bottom: roundPrice(g.bottom), midpoint: roundPrice(g.midpoint),
                size_atr: g.sizeAtr, displacement_atr: g.displacementAtr,
                age_bars: g.ageBars, fill: g.fill, fill_pct: g.fillPct,
            })),
            micro_measuring_gaps: microGaps,
            thresholds: { min_size_atr: 0.3, min_displacement_atr: 0.8 },
            note: 'order blocks are deliberately absent — weakest evidence, added last per the tools-upgrade plan',
        },
        distancesAtr: Object.fromEntries(
            gaps.slice(0, 5).map((g, i) => [`gap_${i + 1}_mid`, atrsBetween((g.top + g.bottom) / 2, last, atr)]),
        ),
        summary: `${gaps.length} FVG(s) ≥0.3×ATR with displacement, ${unfilled} unfilled${microGaps.length > 0 ? `, ${microGaps.length} micro measuring gap(s)` : ''}`,
    });
};

const srZones = (call: ToolCall, candles: Kline[], atr: number): string => {
    const zones = candles.length >= 30 && atr > 0 ? readSrZones(candles, atr) : null;
    const range = candles.length >= 20 && atr > 0 ? readRangeState(candles, atr) : null;
    if (!zones && !range) return refuse(call, candles.length, 'need ≥30 closed candles and a measurable ATR');
    const rows = zones?.zones ?? [];
    return answer(call, candles.length, {
        values: {
            zones: rows.map(z => ({
                kind: z.kind, top: roundPrice(z.top), bottom: roundPrice(z.bottom),
                touches: z.touches, age_bars: z.ageBars, distance_atr: z.distanceAtr,
            })),
            range_state: range && {
                range_high: roundPrice(range.rangeHigh), range_low: roundPrice(range.rangeLow), mid: roundPrice(range.mid),
                position_pct: range.positionPct, verdict: range.verdict, width_atr: range.widthAtr,
            },
            cluster_tolerance_atr: zones?.clusterToleranceAtr ?? null,
        },
        distancesAtr: Object.fromEntries(rows.slice(0, 5).map((z, i) => [`zone_${i + 1}`, z.distanceAtr])),
        summary: `${rows.length} S/R zone(s); price in ${range?.verdict ?? 'n/a'} of the ${call.tf} dealing range`,
    });
};

const wyckoffEvents = (call: ToolCall, candles: Kline[], atr: number): string => {
    const read = candles.length >= 40 && atr > 0 ? readWyckoff(candles, atr) : null;
    if (!read) return refuse(call, candles.length, 'need ≥40 closed candles and a measurable ATR');
    const last = lastClose(candles);
    const { range, events } = read;
    return answer(call, candles.length, {
        values: {
            range: range && { top: roundPrice(range.top), bottom: roundPrice(range.bottom), bars: range.bars, width_atr: range.widthAtr },
            events: events.map(e => ({
                kind: e.kind, time: e.time, level: roundPrice(e.level),
                volume_ratio: e.volumeRatio, confidence: e.confidence, detail: e.detail,
            })),
            bias: read.bias,
            thresholds: read.thresholds,
            note: read.note,
        },
        distancesAtr: range
            ? { range_top: atrsBetween(range.top, last, atr), range_bottom: atrsBetween(range.bottom, last, atr) }
            : {},
        summary: range
            ? `${range.widthAtr}×ATR range over ${range.bars} bars; ${events.length} event(s), bias ${read.bias ?? 'none'}`
            : `no qualifying range on ${call.tf} (last 30 bars wider than ${read.thresholds.maxWidthAtr}×ATR)`,
    });
};

const TOOLS: Readonly<Record<string, StructureTool>> = {
    swing_structure: { bars: 220, evidence: 'structural', read: swingStructure },
    liquidity: { bars: 220, evidence: 'structural', read: liquidity },
    imbalances: {
        bars: 120, evidence: 'structural', read: imbalances,
        note: 'FVG detection reuses structure/fairValueGaps.detectFvg (the one detector)',
    },
    sr_zones: { bars: 220, evidence: 'structural', read: srZones },
    wyckoff_events: { bars: 160, evidence: 'documented', read: wyckoffEvents },
};

export const runStructureTool = async (
    name: string,
    symbolInput: string,
    tf: string = '1h',
    asofMs: number = Date.now(),
): Promise<string> => {
    const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
    const call: ToolCall = {
        tool: name, asof: asofMs, symbol: normalizeSymbol(symbolInput), tf, params: {},
        notes: tool ? [FUTURES_VENUE, ...(tool.note ? [tool.note] : [])] : [],
        evidence: tool?.evidence ?? 'structural',
    };
    if (!tool) return refuse(call, 0, `"${name}" has no runner`);
    try {
        const candles = await fetchRecentCandles(call.symbol, tf, tool.bars, asofMs);
        return tool.read(call, candles, atr14(candles));
    } catch (error) {
        return fetchFailed(call, error);
    }
};
