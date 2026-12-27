/** The packet's text on level sweeps, candles and chart patterns. */
import type { HarnessTimeframe } from '../../../constants/harnessDataContract';
import { fmtPricePlain, priceDecimals } from '../../../utils/formatters';
import { patternStatus, type DetectedPattern } from '../../../utils/patternDetection';
import type { CandlePatternScan } from '../candlePatterns/scanCandlePatterns';
import { formatCandleHistoryInsight } from './candleHistory';
import { fmtShare, mdTable, type Cell } from './markdown';
import { SLOWEST_FIRST } from './trendSections';
import type { HybridDataPacket } from './types';

const CANDLES_SHOWN = 8;

const fmtCandlePrice = (v: number): string => Number.isFinite(v) ? fmtPricePlain(v) : '?';

const candlePatternRows = (timeframe: HarnessTimeframe, scan: CandlePatternScan): Cell[][] => {
    if (scan.windowSize === 0) return [[timeframe, '—', 'insufficient data', '—', '—', '—']];
    const strongest = [...scan.patterns].sort((a, b) => b.strength - a.strength).slice(0, 5);
    if (strongest.length === 0) {
        const swings = `HH=${scan.higherHighs} HL=${scan.higherLows} LH=${scan.lowerHighs} LL=${scan.lowerLows}`;
        return [[timeframe, 'none', `last ${scan.windowSize}`, '—', '—', swings]];
    }
    return strongest.map(p => [
        timeframe,
        p.name,
        p.direction,
        fmtShare(p.strength),
        p.priceLevel !== undefined ? `$${fmtCandlePrice(p.priceLevel)}` : '—',
        p.note ?? '',
    ]);
};

/** Marked as geometry so they aren't read as candle patterns. A line with two touches is named an assumption: any two
 *  wicks can line up. The anchor prices let the model draw the shape without recalling them. */
const chartPatternRows = (timeframe: HarnessTimeframe, patterns: DetectedPattern[]): Cell[][] =>
    [...patterns].sort((a, b) => b.confidence - a.confidence).slice(0, 2).map(p => {
        const assumed = patternStatus(p) === 'assumption';
        const anchors = p.anchors?.length ? ` · anchors ${p.anchors.map(a => a.price.toFixed(priceDecimals(a.price))).join(' / ')}` : '';
        return [
            timeframe,
            p.name,
            p.type,
            fmtShare(p.confidence),
            '—',
            `geometry (${p.touches} touches, ${assumed ? 'UNCONFIRMED' : 'confirmed'})${anchors} · ${p.description}${
                assumed ? ' · ASSUMPTION, not a setup: this line has no third touch' : ''}`,
        ];
    });

const candleLine = (timeframe: HarnessTimeframe, { candles }: CandlePatternScan): string => {
    if (!candles?.length) return `**${timeframe} OHLC:** insufficient`;
    const recent = candles.slice(-CANDLES_SHOWN);
    const prices = recent.map(c => [c.open, c.high, c.low, c.close].map(fmtCandlePrice).join('/')).join(' · ');
    return `**${timeframe}** (O/H/L/C, oldest→newest, last ${recent.length}): ${prices}`;
};

export const patternSection = (data: HybridDataPacket, compact: boolean): string[] => {
    const { liquiditySweeps, candleHistory, detectedPatterns, chartPatterns } = data;
    return [
        '### Sweeps / candles / patterns',
        liquiditySweeps.length > 0
            ? mdTable(['TF', 'Sweep'], liquiditySweeps.map(s => [s.timeframe, s.text]))
            : 'Sweeps: none on last completed candle.',
        mdTable(
            ['TF', 'Sequence', 'Summary', 'Dominant'],
            SLOWEST_FIRST.map(tf => {
                const { sequence, summary, dominantTrend } = candleHistory[tf];
                return [tf, sequence.join('') || '—', summary, dominantTrend];
            }),
        ),
        compact ? '' : formatCandleHistoryInsight(candleHistory),
        mdTable(['TF', 'Pattern', 'Dir', 'Str', 'Level', 'Note'], [
            ...SLOWEST_FIRST.flatMap(tf => candlePatternRows(tf, detectedPatterns[tf])),
            ...SLOWEST_FIRST.flatMap(tf => chartPatternRows(tf, chartPatterns[tf])),
        ]),
        compact ? '' : SLOWEST_FIRST.map(tf => candleLine(tf, detectedPatterns[tf])).join('\n'),
    ];
};
