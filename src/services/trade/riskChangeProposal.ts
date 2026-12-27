/**
 * A model may propose a change to a risk limit, but only the trader can apply it, on a card. A tighter limit takes one
 * tap, a looser one two. `classifyRiskChange` decides which it is:
 * - risk percent, leverage, daily loss, trades per day: lower is tighter.
 * - lowest expected profit (`minEdgeR`): higher is tighter.
 * - set of limits: 'default' is tighter than 'ftmo'.
 * - account size and fixed risk amount: lower is tighter. Switching between a fixed amount and a percent (from or to 0)
 * is never tighter.
 * - the trader's own risk rules (text): always looser, because code can't judge them.
 * - `exchange.<connection>.<cap>`, a limit for real orders: lower or off is tighter.
 * There is one open proposal per limit; a new one replaces it.
 */

import { getHarnessSettings, getSessionGuardConfig, RISK_CONSTITUTION_MAX_CHARS } from '../../utils/harnessSettings';
import { harnessTurn } from '../../utils/harnessMarks';
import { createProposalLifecycle } from './proposalStoreFactory';
import {
    cachedExchangeLimit, exchangeLimitField, exchangeLimitLabel, isExchangeLimitTarget, EXCHANGE_LIMIT_FIELDS,
    type ExchangeLimitTarget,
} from '../exchange/exchangeLimits';

type HarnessRiskTarget =
    | 'riskPercent'
    | 'defaultLeverage'
    | 'minEdgeR'
    | 'guardDailyLossPct'
    | 'guardMaxTradesPerDay'
    | 'guardStreakPause'
    | 'guardPostLossCooldownMin'
    | 'guardPreset'
    | 'equityUsd'
    | 'riskAmountUsd'
    | 'riskConstitution';

export type RiskTarget = HarnessRiskTarget | ExchangeLimitTarget;

/** The limits August holds itself. A connected exchange adds its own caps. */
export const RISK_TARGETS: readonly HarnessRiskTarget[] = [
    'equityUsd', 'riskPercent', 'riskAmountUsd', 'riskConstitution', 'defaultLeverage', 'minEdgeR',
    'guardDailyLossPct', 'guardMaxTradesPerDay', 'guardStreakPause',
    'guardPostLossCooldownMin', 'guardPreset',
];

export interface RiskChangeProposal {
    id: string;
    target: RiskTarget;
    /** Why, in the agent's words. Printed on the card. */
    reason: string;
    /** The value when the change was proposed; the card shows it as "before". */
    currentValue: number | string;
    proposedValue: number | string;
    direction: 'tighten' | 'loosen';
    createdAt: string;
}

export type RiskChangeState = 'confirmed' | 'dismissed';

export type RiskChangeCheck =
    | { ok: true; proposal: RiskChangeProposal }
    | { ok: false; refused: string };

/** The same limits as in harnessSettings, so that no card offers a value the app would refuse. */
export const RISK_TARGET_LIMITS: Record<Exclude<HarnessRiskTarget, 'guardPreset' | 'riskConstitution'>, { min: number; max: number; integer?: boolean; label: string }> = {
    equityUsd: { min: 0, max: 1_000_000_000, label: 'account equity (USD; 0 = not set)' },
    riskPercent: { min: 0.1, max: 10, label: 'risk per trade (%)' },
    riskAmountUsd: { min: 0, max: 100_000, label: 'risk amount per trade (USD; 0 = use risk %)' },
    defaultLeverage: { min: 1, max: 200, integer: true, label: 'default leverage (×)' },
    minEdgeR: { min: -5, max: 5, label: 'minimum edge (R)' },
    guardDailyLossPct: { min: 0.5, max: 10, label: 'daily loss limit (%)' },
    guardMaxTradesPerDay: { min: 1, max: 50, integer: true, label: 'max trades per day' },
    guardStreakPause: { min: 0, max: 20, integer: true, label: 'loss-streak pause (trades; 0 disables)' },
    guardPostLossCooldownMin: { min: 0, max: 1440, integer: true, label: 'post-loss cooldown (min; 0 disables)' },
};

const isRiskTarget = (v: unknown): v is RiskTarget =>
    typeof v === 'string' && ((RISK_TARGETS as readonly string[]).includes(v) || isExchangeLimitTarget(v));

/** What the card calls this limit. */
export const riskTargetLabel = (target: RiskTarget): string => {
    if (isExchangeLimitTarget(target)) return exchangeLimitLabel(target);
    if (target === 'guardPreset') return 'session-guard preset';
    if (target === 'riskConstitution') return 'risk constitution';
    return RISK_TARGET_LIMITS[target].label;
};

/** The value that counts now. A limit the trader never set comes from the chosen set. */
export const currentRiskValue = (target: RiskTarget): number | string | undefined => {
    if (isExchangeLimitTarget(target)) return cachedExchangeLimit(target);
    const settings = getHarnessSettings();
    const guard = getSessionGuardConfig();
    switch (target) {
        case 'guardPreset': return settings.guardPreset ?? 'default';
        case 'riskConstitution': return settings.riskConstitution ?? '';
        case 'guardDailyLossPct': return Math.round(guard.dailyLossLimitPct * 10_000) / 100;
        case 'guardMaxTradesPerDay': return guard.maxTradesPerDay;
        case 'guardStreakPause': return guard.lossStreakPause;
        case 'guardPostLossCooldownMin': return guard.postLossCooldownMin;
        default: return settings[target];
    }
};

/** Tighter or looser? Decides the card's colour and the number of taps. */
export const classifyRiskChange = (
    target: RiskTarget,
    current: number | string,
    proposed: number | string,
): 'tighten' | 'loosen' | 'same' => {
    if (target === 'guardPreset') {
        if (current === proposed) return 'same';
        return proposed === 'default' ? 'tighten' : 'loosen';
    }
    if (target === 'riskConstitution') return current === proposed ? 'same' : 'loosen';
    if (isExchangeLimitTarget(target) && exchangeLimitField(target) === 'enabled') {
        if (current === proposed) return 'same';
        return proposed === 'off' ? 'tighten' : 'loosen';
    }
    const c = typeof current === 'number' ? current : Number(current);
    const p = typeof proposed === 'number' ? proposed : Number(proposed);
    if (!Number.isFinite(c) || !Number.isFinite(p) || c === p) return 'same';
    if (target === 'riskAmountUsd' && (c === 0 || p === 0)) return 'loosen';
    // For these two more is tighter: a higher lowest profit refuses more plans, a longer wait keeps the trader out
    // longer.
    if (target === 'minEdgeR' || target === 'guardPostLossCooldownMin') return p > c ? 'tighten' : 'loosen';
    return p < c ? 'tighten' : 'loosen';
};

const coerceValue = (target: RiskTarget, raw: unknown): { ok: true; value: number | string } | { ok: false; refused: string } => {
    if (target === 'guardPreset') {
        if (raw === 'default' || raw === 'ftmo') return { ok: true, value: raw };
        return { ok: false, refused: 'guardPreset must be "default" or "ftmo"' };
    }
    if (target === 'riskConstitution') {
        if (typeof raw !== 'string') return { ok: false, refused: 'riskConstitution must be text' };
        const text = raw.trim();
        return text.length <= RISK_CONSTITUTION_MAX_CHARS
            ? { ok: true, value: text }
            : { ok: false, refused: `riskConstitution must be at most ${RISK_CONSTITUTION_MAX_CHARS} characters` };
    }
    if (isExchangeLimitTarget(target) && exchangeLimitField(target) === 'enabled') {
        if (raw === true || raw === 'on') return { ok: true, value: 'on' };
        if (raw === false || raw === 'off') return { ok: true, value: 'off' };
        return { ok: false, refused: `${target} must be true or false` };
    }
    const limits: { min?: number; max?: number; integer?: boolean } = isExchangeLimitTarget(target)
        ? EXCHANGE_LIMIT_FIELDS[exchangeLimitField(target)] : RISK_TARGET_LIMITS[target];
    const { min = -Infinity, max = Infinity } = limits;
    if (raw === null || raw === undefined || typeof raw === 'boolean' || String(raw).trim() === '') return { ok: false, refused: `${target} must be a number` };
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isFinite(n)) return { ok: false, refused: `${target} must be a number` };
    if (n < min || n > max) {
        return { ok: false, refused: `${target} must be between ${min} and ${max}` };
    }
    if (limits.integer && !Number.isInteger(n)) {
        return { ok: false, refused: `${target} must be a whole number` };
    }
    return { ok: true, value: n };
};

/** How long the card offers to undo the change. */
export const RISK_REVERT_WINDOW_MS = 60_000;

const MAX_PROPOSALS = 200;
/** Open proposals by limit, decisions by the id of the proposal. */
const lifecycle = createProposalLifecycle<
    RiskTarget,
    RiskChangeProposal,
    { previousValue: number | string }
>(MAX_PROPOSALS, proposal => proposal.target, RISK_REVERT_WINDOW_MS);

/** Checks a proposal against the value that counts now. */
export const checkRiskChangeProposal = (input: {
    target: RiskTarget;
    value: unknown;
    reason: unknown;
    currentValue: number | string;
}): RiskChangeCheck => {
    const target = input?.target;
    if (!isRiskTarget(target)) return { ok: false, refused: 'a risk change needs a known target' };
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) return { ok: false, refused: 'a risk change needs a reason the trader can read' };
    const value = coerceValue(target, input.value);
    if (!value.ok) return value;
    const direction = classifyRiskChange(target, input.currentValue, value.value);
    if (direction === 'same') {
        return { ok: false, refused: `${target} is already ${String(input.currentValue)} — a proposal must change it` };
    }
    return {
        ok: true,
        proposal: {
            // A new id per proposal, so that an earlier decision on the same limit doesn't count for it.
            id: `risk-${target}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            target,
            reason,
            currentValue: input.currentValue,
            proposedValue: value.value,
            direction,
            createdAt: new Date().toISOString(),
        },
    };
};

/** Notes a proposal with the present value. It replaces an open one for the same limit. */
export const proposeRiskChange = (input: { target: unknown; value: unknown; reason: unknown }): RiskChangeCheck => {
    const target = (input ?? {}).target;
    if (!isRiskTarget(target)) return { ok: false, refused: 'a risk change needs a known target' };
    const currentValue = currentRiskValue(target);
    if (currentValue === undefined) return { ok: false, refused: `August holds no exchange connection for ${target}` };
    const checked = checkRiskChangeProposal({ target, value: input?.value, reason: input?.reason, currentValue });
    if (!checked.ok) return checked;
    lifecycle.stage(target, checked.proposal);
    return checked;
};

/** Every card still waiting, the exchange caps included. */
export const openRiskChanges = (): RiskChangeProposal[] => lifecycle.open();

export const pendingRiskChange = (target: RiskTarget): RiskChangeProposal | undefined => lifecycle.pending(target);

export const riskChangeStateOf = (proposalId: string): RiskChangeState | undefined => lifecycle.state(proposalId);

/**
 * The trader said yes. Returns the proposal to apply. `expectedId` is the id of the card that was tapped: an older card
 * for the same limit may still be on screen, and its tap must do nothing.
 */
export const confirmRiskChange = (target: RiskTarget, expectedId?: string): RiskChangeProposal | undefined =>
    lifecycle.confirm(target, expectedId);

/** The trader said no. An older card does nothing here either. */
export const dismissRiskChange = (target: RiskTarget, expectedId?: string): boolean =>
    lifecycle.dismiss(target, expectedId);

// Undo

/** Notes the value from before the change, by the id of the proposal, so that the card can bring it back. */
export const markRiskRevertWindow = (proposalId: string, previousValue: number | string, nowMs = Date.now()): void =>
    lifecycle.openRevert(proposalId, { previousValue }, nowMs);

export const riskRevertOf = (proposalId: string, nowMs = Date.now()): { previousValue: number | string; msLeft: number } | undefined =>
    lifecycle.revertOf(proposalId, nowMs);

export const clearRiskRevertWindow = (proposalId: string): void => { lifecycle.clearRevert(proposalId); };

/** After a reload: brings back a card that was stored with its message, open or already decided. */
export const seedRiskChangeForHydration = (proposal: RiskChangeProposal, decidedState?: RiskChangeState): void =>
    lifecycle.seedForHydration(proposal, decidedState);

export const __clearRiskChangesForTests = (): void => { lifecycle.clear(); };

// Notes to the model

/** The limit was changed; the next change needs a new card. */
export const formatRiskChangeAppliedForModel = (p: RiskChangeProposal): string => harnessTurn(
    `[RISK CHANGE APPLIED — the app, not the trader] The trader CONFIRMED your proposal:`
    + ` ${p.target} ${String(p.currentValue)} -> ${String(p.proposedValue)} (${p.direction}).`
    + ` The new limit is in force now and every sizing/guard read sees it.`
    + ` Do not propose another change to the same limit without a new reason; a revert is the trader's call, not yours.`,
);

/** The change was undone. `currentValue` is the value that counts again. */
export const formatRiskChangeRevertedForModel = (p: RiskChangeProposal): string => harnessTurn(
    `[RISK CHANGE REVERTED — the app, not the trader] The trader reverted your confirmed change:`
    + ` ${p.target} is back at ${String(p.currentValue)} (from ${String(p.proposedValue)}).`
    + ` Reason with the restored limit; do not re-propose the same change without something new.`,
);
