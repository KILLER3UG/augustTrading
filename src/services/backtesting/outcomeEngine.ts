/**
 * How a trade ended, worked out from the candles. The review of a trade, the backtest and the autopilot all use these
 * rules:
 * - The first candle that touches the entry fills it.
 * - After TP1 half is closed and the stop moves to the entry.
 * - A touch of the stop is noted and the search goes on. At 150% of the distance to the stop it is a loss, unless TP1
 * was reached.
 * - The stop and a target in one candle count as a loss.
 * `excludeFormingCandle` leaves out the last candle, because it is still open and may close differently.
 */

import { Kline } from '../../types';
import { sanitizeLevelOrdering } from '../../utils/levelOrder';

type ScanTpLevel = 'TP1' | 'TP2' | 'TP3';

interface TradeScanHit {
  level: ScanTpLevel;
  price: number;
  candleIndex: number;
  candleTime: string;
  /** Duration since the entry candle (entry-relative label). */
  timeAfterEntry: string;
}

interface TradeScanResult {
  entryTriggered: boolean;
  entryTriggeredAtIndex: number;
  /** 150% extended-SL price (the hard-stop level before TP1). */
  extendedSlPrice: number;
  maxDrawdown: number;
  slTouched: boolean;
  slTouchIndex?: number;
  slTouchTime?: string;
  slTouchPrice?: number;
  extendedSlExceeded: boolean;
  slExceededIndex?: number;
  slExceededTime?: string;
  tpHits: TradeScanHit[];
  /** TP1 hit → scale out; the effective stop moved to breakeven. */
  breakevenActive: boolean;
  breakevenHit: boolean;
  breakevenIndex?: number;
  breakevenTime?: string;
  /** The breakeven stop price (= entry). resolveOutcomeFromScan blends a
   *  TP1→breakeven exit as (TP1 + breakeven)/2 instead of full TP1. */
  breakevenPrice?: number;
  /** The stop or the targets are on the wrong side of the entry. Such a plan is never scored. */
  planInvalid?: boolean;
  /** Human-readable reason(s) from utils/levelOrder when `planInvalid`. */
  planInvalidReason?: string;
}

interface OutcomeResolution {
  outcome: 'WIN' | 'LOSS' | 'OPEN' | 'INVALID';
  hitTarget: 'NONE' | 'SL' | 'TP1' | 'TP2' | 'TP3';
  exitPrice?: number;
  exitTime?: string;
  exitCandleIndex?: number;
  invalidReason?: string;
}

/** Format duration in human-readable form (shared by all engines). */
export const formatDurationMs = (ms: number): string => {
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  if (hours > 0) return `${hours}h ${remainingMinutes}m`;
  return `${minutes}m`;
};

/** The caller turns the result into its own form. With `startIndex` the position is already open at that candle. */
export const scanTradeOutcome = (
  klines: Kline[],
  entryPrice: number,
  stopLoss: number,
  takeProfits: number[],
  isLong: boolean,
  options?: { excludeFormingCandle?: boolean; startIndex?: number },
): TradeScanResult => {
  const scanKlines = options?.excludeFormingCandle && klines.length > 1 ? klines.slice(0, -1) : klines;
  const [tp1, tp2, tp3] = takeProfits;

  const slDistance = Math.abs(entryPrice - stopLoss);
  const extendedSlPrice = isLong
    ? stopLoss - slDistance * 0.5  // 150% of SL distance below entry for Long
    : stopLoss + slDistance * 0.5; // 150% of SL distance above entry for Short

  const empty: TradeScanResult = {
    entryTriggered: false,
    entryTriggeredAtIndex: -1,
    extendedSlPrice,
    maxDrawdown: 0,
    slTouched: false,
    extendedSlExceeded: false,
    tpHits: [],
    breakevenActive: false,
    breakevenHit: false,
  };

  // A plan the wrong way round would count as an instant win, so it isn't scored. A level of 0 means that there is
  // none.
  const orderCheck = sanitizeLevelOrdering(
    isLong ? 'Long' : 'Short',
    Number.isFinite(entryPrice) && entryPrice > 0 ? entryPrice : null,
    Number.isFinite(stopLoss) && stopLoss > 0 ? stopLoss : null,
    takeProfits.map((tp) => (Number.isFinite(tp) && tp > 0 ? tp : null)),
  );
  if (!orderCheck.ok) {
    return { ...empty, planInvalid: true, planInvalidReason: orderCheck.fixes.join('; ') };
  }

  if (scanKlines.length === 0) return empty;

  // --- Entry trigger: first candle touching the entry level ---
  // Limit-fill semantics (matches all three engines): a Long fills when
  // price comes DOWN to the level; a Short fills when price goes UP to it.
  let entryTriggeredAtIndex = -1;
  if (options?.startIndex !== undefined) {
    entryTriggeredAtIndex = options.startIndex;
  } else {
    for (let i = 0; i < scanKlines.length; i++) {
      const candle = scanKlines[i];
      if (isLong) {
        if (candle.low <= entryPrice) { entryTriggeredAtIndex = i; break; }
      } else {
        if (candle.high >= entryPrice) { entryTriggeredAtIndex = i; break; }
      }
    }
  }
  if (entryTriggeredAtIndex === -1) return empty;
  empty.entryTriggered = true;
  empty.entryTriggeredAtIndex = entryTriggeredAtIndex;

  const result = empty;
  const entryCandleTime = scanKlines[entryTriggeredAtIndex].time;
  const timeLabel = (t: number): string => formatDurationMs(t - entryCandleTime);

  // On the candle of the entry, the price may have touched the target before the entry. Such a target doesn't count,
  // unless the candle opened at or past the entry. With `startIndex` the position was open before.
  const entryCandle = scanKlines[entryTriggeredAtIndex];
  const entryCandleAmbiguous = options?.startIndex === undefined
    && !(isLong ? entryCandle.open <= entryPrice : entryCandle.open >= entryPrice);

  // --- Scan from the entry candle ---
  for (let i = entryTriggeredAtIndex; i < scanKlines.length; i++) {
    const candle = scanKlines[i];
    const candleTimeStr = new Date(candle.time).toISOString();
    const canCreditTp = i !== entryTriggeredAtIndex || !entryCandleAmbiguous;

    if (isLong) {
      const dd = (entryPrice - candle.low) / entryPrice * 100;
      result.maxDrawdown = Math.max(result.maxDrawdown, dd);

      // A loss, unless TP1 was reached.
      if (!result.breakevenActive && candle.low <= extendedSlPrice) {
        result.extendedSlExceeded = true;
        result.slExceededIndex = i;
        result.slExceededTime = candleTimeStr;
        break;
      }

      // After TP1 the effective stop is breakeven (entry).
      if (result.breakevenActive) {
        if (!result.breakevenHit && candle.low <= entryPrice) {
          result.breakevenHit = true;
          result.breakevenIndex = i;
          result.breakevenTime = candleTimeStr;
          result.breakevenPrice = entryPrice;
        }
      } else if (candle.low <= stopLoss) {
        // The last touch, not the first, because it is compared with the candle of the target.
        result.slTouched = true;
        result.slTouchIndex = i;
        result.slTouchTime = candleTimeStr;
        result.slTouchPrice = stopLoss;
        // The price may still reach a target or 150%.
      }

      // TPs count as REAL hits even after an SL touch (within the zone).
      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP1') && tp1 > 0 && candle.high >= tp1) {
        result.tpHits.push({ level: 'TP1', price: tp1, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
        result.breakevenActive = true; // TP1 hit → scale out, stop to breakeven
      }
      // After the stop at the entry nothing is left of the position.
      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP2') && tp2 > 0 && !result.breakevenHit && candle.high >= tp2) {
        result.tpHits.push({ level: 'TP2', price: tp2, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
      }
      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP3') && tp3 > 0 && !result.breakevenHit && candle.high >= tp3) {
        result.tpHits.push({ level: 'TP3', price: tp3, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
        break; // All targets were reached.
      }
    } else {
      // Short position (mirrored)
      const dd = (candle.high - entryPrice) / entryPrice * 100;
      result.maxDrawdown = Math.max(result.maxDrawdown, dd);

      if (!result.breakevenActive && candle.high >= extendedSlPrice) {
        result.extendedSlExceeded = true;
        result.slExceededIndex = i;
        result.slExceededTime = candleTimeStr;
        break;
      }

      if (result.breakevenActive) {
        if (!result.breakevenHit && candle.high >= entryPrice) {
          result.breakevenHit = true;
          result.breakevenIndex = i;
          result.breakevenTime = candleTimeStr;
          result.breakevenPrice = entryPrice;
        }
      } else if (candle.high >= stopLoss) {
        // The last touch, as above.
        result.slTouched = true;
        result.slTouchIndex = i;
        result.slTouchTime = candleTimeStr;
        result.slTouchPrice = stopLoss;
      }

      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP1') && tp1 > 0 && candle.low <= tp1) {
        result.tpHits.push({ level: 'TP1', price: tp1, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
        result.breakevenActive = true;
      }
      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP2') && tp2 > 0 && !result.breakevenHit && candle.low <= tp2) {
        result.tpHits.push({ level: 'TP2', price: tp2, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
      }
      if (canCreditTp && !result.tpHits.some(h => h.level === 'TP3') && tp3 > 0 && !result.breakevenHit && candle.low <= tp3) {
        result.tpHits.push({ level: 'TP3', price: tp3, candleIndex: i, candleTime: candleTimeStr, timeAfterEntry: timeLabel(candle.time) });
        break;
      }
    }
  }

  return result;
};

/**
 * INVALID for a plan the wrong way round. A stop and a target in one candle are a loss. A target after a touch of the
 * stop is a win at the highest target. A touch without a target, or 150%, is a loss. Everything else is OPEN.
 */
export const resolveOutcomeFromScan = (scan: TradeScanResult): OutcomeResolution => {
  if (scan.planInvalid) {
    return {
      outcome: 'INVALID',
      hitTarget: 'NONE',
      invalidReason: scan.planInvalidReason,
    };
  }
  if (scan.tpHits.length > 0) {
    const firstTp = scan.tpHits[0];
    const sameCandleSlFill = scan.slTouched && firstTp.candleIndex === scan.slTouchIndex;
    if (sameCandleSlFill) {
      return {
        outcome: 'LOSS',
        hitTarget: 'SL',
        exitPrice: scan.slTouchPrice ?? undefined,
        exitTime: scan.slTouchTime,
        exitCandleIndex: scan.slTouchIndex,
      };
    }
    const lastTp = scan.tpHits[scan.tpHits.length - 1];
    // Half was closed at TP1 and the rest at the last target, so the exit is the middle of the two.
    const scaleOutEntryTp = scan.tpHits[0];
    const blendedExit =
      scan.tpHits.length > 1 && Number.isFinite(scaleOutEntryTp.price) && Number.isFinite(lastTp.price)
        ? (scaleOutEntryTp.price + lastTp.price) / 2
        : scan.tpHits.length === 1 &&
            scan.breakevenHit &&
            typeof scan.breakevenPrice === 'number' &&
            Number.isFinite(scan.breakevenPrice)
          ? (scaleOutEntryTp.price + scan.breakevenPrice) / 2
          : lastTp.price;
    return {
      outcome: 'WIN',
      hitTarget: lastTp.level,
      exitPrice: blendedExit,
      exitTime: lastTp.candleTime,
      exitCandleIndex: lastTp.candleIndex,
    };
  }
  if (scan.extendedSlExceeded && scan.slExceededIndex !== undefined) {
    return {
      outcome: 'LOSS',
      hitTarget: 'SL',
      exitPrice: scan.extendedSlPrice,
      exitTime: scan.slExceededTime,
      exitCandleIndex: scan.slExceededIndex,
    };
  }
  if (scan.slTouched && scan.slTouchIndex !== undefined) {
    return {
      outcome: 'LOSS',
      hitTarget: 'SL',
      exitPrice: scan.slTouchPrice ?? undefined,
      exitTime: scan.slTouchTime,
      exitCandleIndex: scan.slTouchIndex,
    };
  }
  return { outcome: 'OPEN', hitTarget: 'NONE' };
};

/** Realized excursion over the live position window, in raw price percent. */
interface TradeExcursions {
  /** Worst move against the position while it was open. 0 = never adverse. */
  maePercent: number;
  /** Best move in favor before the exit. 0 = never favorable. */
  mfePercent: number;
}

/**
 * The worst and the best move while the position was open, in percent of the price and without leverage. `maxDrawdown`
 * also counts candles after the end.
 */
export const computeTradeExcursions = (
  klines: Kline[],
  entryIndex: number,
  exitIndex: number,
  entryPrice: number,
  isLong: boolean,
): TradeExcursions | null => {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return null;
  if (!Number.isInteger(entryIndex) || !Number.isInteger(exitIndex)) return null;
  const from = Math.max(0, entryIndex);
  const to = Math.min(klines.length - 1, Math.max(from, exitIndex));
  // An empty window means there was no tape to measure, which is not the same
  // fact as "the position never moved". Report null, never a clean-looking 0.
  if (to < from) return null;

  let maePercent = 0;
  let mfePercent = 0;
  for (let i = from; i <= to; i++) {
    const { high, low } = klines[i];
    // One broken candle would make the whole result NaN.
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
    if (isLong) {
      maePercent = Math.max(maePercent, ((entryPrice - low) / entryPrice) * 100);
      mfePercent = Math.max(mfePercent, ((high - entryPrice) / entryPrice) * 100);
    } else {
      maePercent = Math.max(maePercent, ((high - entryPrice) / entryPrice) * 100);
      mfePercent = Math.max(mfePercent, ((entryPrice - low) / entryPrice) * 100);
    }
  }
  return { maePercent, mfePercent };
};

/** With leverage, as the trade log stores it. */
export const toLeveragedExcursionPct = (
  rawPercent: number | undefined,
  leverage: number | undefined,
): number | undefined =>
  rawPercent === undefined || !Number.isFinite(rawPercent)
    ? undefined
    : Math.round(rawPercent * (leverage && leverage > 0 ? leverage : 1) * 10) / 10;

/** The result in R from prices alone: the move divided by the distance to the stop, both without leverage. */
export const realizedRFromPrices = (
  entryPrice: number,
  stopPrice: number,
  exitPrice: number,
  isLong: boolean,
): number | null => {
  if (![entryPrice, stopPrice, exitPrice].every(Number.isFinite)) return null;
  const slDistance = Math.abs(entryPrice - stopPrice);
  if (entryPrice <= 0 || slDistance <= 0) return null;
  const move = isLong ? exitPrice - entryPrice : entryPrice - exitPrice;
  return move / slDistance;
};
