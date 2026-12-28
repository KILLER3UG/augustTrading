/**
 * Everything about market structure in one read, and as text for the AI model. Each line of text gives a price, because
 * models weigh numbers more than words.
 */

import type { Kline } from '../../../types';
import { detectEqualLevels, type EqualLevels } from './equalLevels';
import { describeGap, detectFvg, type Fvg } from './fairValueGaps';
import { buildDolTargets, describeTarget, type DolTarget, type PeriodLevel } from './liquidityTargets';
import { describeMeasuredMove, projectMeasuredMove, type MeasuredMove } from './measuredMove';
import { describeOrderBlock, detectOrderBlocks, type OrderBlock } from './orderBlocks';
import { computePremiumDiscount, describeRange, type PremiumDiscount } from './rangePosition';
import { detectSweepReversals, type SweepReversal } from './sweepReversals';
import { computeSessionCvd, describeCvd, type CvdRead } from './volumeDelta';
import { weekTimeNotes } from './weekTimes';

/** From 1h candles, but for the range, which is from 4h. */
export interface SmcStructureRead {
    equalLevels: EqualLevels;
    fvg: Fvg[];
    orderBlocks: OrderBlock[];
    premiumDiscount: PremiumDiscount | null;
    dolTargets: DolTarget[];
    cvd: CvdRead | null;
    measuredMove: MeasuredMove | null;
    weekTimes: string[];
    sweepReversals: SweepReversal[];
}

export const buildSmcStructureRead = ({ klines1h, klines4h, currentPrice, dolLevels, now = new Date() }: {
    klines1h: Kline[];
    klines4h: Kline[];
    currentPrice: number;
    dolLevels: PeriodLevel[];
    now?: Date;
}): SmcStructureRead => {
    const equalLevels = detectEqualLevels(klines1h);
    const dolTargets = buildDolTargets(currentPrice, dolLevels);
    return {
        equalLevels,
        fvg: detectFvg(klines1h),
        orderBlocks: detectOrderBlocks(klines1h),
        premiumDiscount: computePremiumDiscount(klines4h, undefined, currentPrice),
        dolTargets,
        cvd: computeSessionCvd(klines1h),
        measuredMove: projectMeasuredMove(klines1h),
        weekTimes: weekTimeNotes(now),
        sweepReversals: detectSweepReversals(klines1h, [
            ...equalLevels.equalHighs.map(h => ({ price: h.level, label: `EQH ×${h.touches}` })),
            ...equalLevels.equalLows.map(l => ({ price: l.level, label: `EQL ×${l.touches}` })),
            ...dolTargets,
        ]),
    };
};

/**
 * What was looked for and not found is named too, or it would look like nobody checked. The text says that a gap is
 * support or resistance and no magnet: most 30m gaps stay open for the rest of the session.
 */
export const formatSmcStructureBlock = (read: SmcStructureRead, currentPrice: number): string => {
    const { equalLevels, fvg, orderBlocks, sweepReversals, premiumDiscount, dolTargets, cvd, measuredMove, weekTimes } = read;
    const line = (title: string, found: string[], none: string, note = ''): string =>
        `${title}: ${found.length > 0 ? found.join(' · ') + note : none}`;
    return [
        '### SMC structure (code-detected)',
        line('Liquidity pools', equalLevels.lines.slice(0, 4), 'no equal highs/lows in the last 60 1h candles.'),
        line('FVG', fvg.map(describeGap), 'none open in the last 40 1h candles.',
            ' (caveat: 60%+ of 30m FVGs go unmitigated same-session — treat as S/R, not a magnet; CE = limit-entry midpoint)'),
        line('Order blocks', orderBlocks.map(describeOrderBlock), 'no displacement-confirmed OB in the last 40 1h candles.'),
        sweepReversals.length > 0
            ? `Sweep reversals: ${sweepReversals.map(r => r.text).join(' | ')}`
            : 'Sweep reversals: none — no swept pool has reclaimed AND broken structure behind it yet.',
        premiumDiscount && describeRange(premiumDiscount),
        line('Draw on liquidity', dolTargets.map(t => describeTarget(t, currentPrice)), 'no untested period levels remain.',
            ' (T1 = internal pool — partial there; T2 = external — runner)'),
        cvd && describeCvd(cvd),
        measuredMove && describeMeasuredMove(measuredMove, currentPrice),
        weekTimes.length > 0 && `Seasonality: ${weekTimes.join(' · ')}`,
    ].filter(Boolean).join('\n');
};
