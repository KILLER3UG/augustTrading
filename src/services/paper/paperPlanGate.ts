/** Checks the plan behind a paper order before anything is placed. */
import { fallbackAdversaryVerdict } from '../trade/adversaryReview';
import { evaluatePlanLocalSync } from '../trade/proposalGate';
import type { PaperOrderInput } from './paperCore';
import { finitePositive } from './paperNumbers';

/**
 * Refuses a plan whose levels are the wrong way round, or whose stop or target price has already passed.
 * Anything milder comes back as a warning on the receipt.
 */
export const paperPlanGate = (
    input: PaperOrderInput,
    mark: number | null,
): { ok: boolean; reason?: string; warnings: string[] } => {
    const warnings: string[] = [];
    if (!Number.isFinite(input.entry_price) || !Number.isFinite(input.stop_loss)) return { ok: true, warnings };
    const levels = {
        symbol: input.symbol ?? '',
        direction: input.side === 'short' ? 'Short' as const : 'Long' as const,
        entry: input.entry_price as number,
        stopLoss: input.stop_loss as number,
        takeProfits: (input.take_profits ?? []).filter(finitePositive),
    };
    const hasTarget = levels.takeProfits.length > 0;

    if (hasTarget) {
        const local = evaluatePlanLocalSync(levels);
        if (local.refusal) {
            if (local.inverted || /inverted|no positive target/i.test(local.refusal)) {
                return { ok: false, reason: `plan gate: ${local.refusal}`, warnings };
            }
            // A paper order carries no win probability, so its expected value cannot be judged, only mentioned.
            warnings.push(`plan gate (no probability supplied): ${local.refusal}`);
        }
        warnings.push(...local.warnings);
    }

    const verdict = fallbackAdversaryVerdict({
        plan: { planId: 'paper-order', ...levels },
        // The check compares price with the entry when there is no target, and would refuse a stop-only order.
        markPrice: hasTarget ? mark : null,
        atr: null,
        candles: [],
    });
    if (verdict.verdict === 'VETO') {
        return { ok: false, reason: `adversary review VETO: ${verdict.objections[0] ?? 'objective plan defect'}`, warnings };
    }
    if (verdict.verdict === 'CAUTION') warnings.push(...verdict.objections);
    return { ok: true, warnings };
};
