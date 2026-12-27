/** Cautions about a plan's reward to risk and stop distance. They only warn, because the trader decides. */
import type { CalibrationEntry } from '../../types';
import { plannedRiskReward } from '../../utils/riskReward';

export type ConfidenceLevel = CalibrationEntry['confidence'];

interface PlanShape {
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    confidence: ConfidenceLevel;
}

/** The reward to risk each confidence level asks for, measured to the target nearest the entry. */
const MIN_RATIO: Record<ConfidenceLevel, number> = { High: 2, Medium: 1.5, Low: 1.2, Avoid: 1 };

/** A stop further than this percent from the entry gets a caution. */
const FAR_STOP_PERCENT = 5;

/** An `atr` of 0 means unknown, so the stop is not compared with it. */
export const planShapeWarnings = ({ entry, stopLoss, takeProfits, confidence }: PlanShape, atr: number): string[] => {
    const warnings: string[] = [];
    const ratio = plannedRiskReward({ entry, stopLoss, takeProfits: takeProfits.filter(tp => tp > 0) });
    const minRatio = MIN_RATIO[confidence];
    if (ratio < minRatio) {
        warnings.push(`R:R ratio (${ratio.toFixed(2)}) below required minimum (${minRatio}) for ${confidence} confidence`);
    }

    const risk = Math.abs(entry - stopLoss);
    if (atr > 0 && risk > 0 && risk < atr) {
        warnings.push(`TIGHT STOP: Stop loss (${risk.toFixed(2)}) is tighter than 1x ATR (${atr.toFixed(2)}). High chance of being stopped out by noise.`);
    }
    if (atr > 0 && risk > atr * 3) {
        warnings.push(`Wide stop loss (${(risk / atr).toFixed(1)}x ATR). Consider reducing position size.`);
    }

    const stopPercent = (risk / entry) * 100;
    if (stopPercent > FAR_STOP_PERCENT) {
        warnings.push(`Stop loss is ${stopPercent.toFixed(1)}% from entry - ensure this aligns with key structure levels.`);
    }
    return warnings;
};
