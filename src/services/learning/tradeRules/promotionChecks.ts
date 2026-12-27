/** When a lesson has enough behind it to become a trading rule, or a lasting memory about the trader. */

import { detectHindsightBias } from './hindsight';

export type RuleEligibility = { ok: true } | { ok: false; refused: string };

/** Whether any text leans on the result of a trade, or no fact from before the entry supports it. */
const usesHindsight = (texts: string[], knowable: readonly string[], seenAfter: readonly string[]): boolean =>
    knowable.length === 0
    || texts.some(detectHindsightBias)
    || seenAfter.map(item => item.trim()).some(item => item && texts.some(text => text.includes(item)));

const countDistinct = (ids: readonly string[]): number => new Set(ids.map(id => id.trim()).filter(Boolean)).size;

/** The model reads these refusals, so keep their wording: a contract check compares it. */
export const checkRulePromotionEligibility = ({ tradeIds, when, action, knowableAtEntry, visibleOnlyAfterResolution = [] }: {
    tradeIds: string[];
    when: string;
    action: string;
    knowableAtEntry: string[];
    visibleOnlyAfterResolution?: string[];
}): RuleEligibility => {
    if (new Set(tradeIds.filter(Boolean)).size < 2) {
        return { ok: false, refused: 'Refused — one trade is not a lesson. Recorded as a candidate lesson; promoting a rule requires N >= 2 distinct trades.' };
    }
    if (usesHindsight([when, action], knowableAtEntry, visibleOnlyAfterResolution)) {
        return { ok: false, refused: 'Refused — hindsight bias detected. A rule may use only facts knowable at entry, never information visible only after resolution.' };
    }
    return { ok: true };
};

export const MIN_PROFILE_BIAS_EVIDENCE = 3;
export const MIN_PROFILE_BIAS_SESSIONS = 3;

export type ProfileBiasEligibility =
    | { ok: true }
    | { ok: false; refused: string; requiresTraderConfirmation?: boolean };

/** Whether a habit has come up often enough, on enough days, to be remembered about the trader. */
export const checkProfileBiasPromotionEligibility = (
    { evidenceIds, sessionIds, biasStatement, knowableAtEntry, affectsRiskRules, traderConfirmed }: {
        /** Trades or chats that show the habit. */
        evidenceIds: readonly string[];
        /** The days or chats they come from. */
        sessionIds: readonly string[];
        biasStatement: string;
        knowableAtEntry: readonly string[];
        /** It is about risk, stops, size or leverage, which only the trader may change. */
        affectsRiskRules?: boolean;
        traderConfirmed?: boolean;
    },
): ProfileBiasEligibility => {
    const evidence = countDistinct(evidenceIds);
    if (evidence < MIN_PROFILE_BIAS_EVIDENCE) {
        return { ok: false, refused: `Refused — persistent trader-profile bias promotion requires evidenceCount >= ${MIN_PROFILE_BIAS_EVIDENCE} (got ${evidence}).` };
    }
    const sessions = countDistinct(sessionIds);
    if (sessions < MIN_PROFILE_BIAS_SESSIONS) {
        return { ok: false, refused: `Refused — persistent trader-profile bias promotion requires >= ${MIN_PROFILE_BIAS_SESSIONS} distinct sessions (got ${sessions}).` };
    }
    if (usesHindsight([biasStatement], knowableAtEntry.filter(fact => fact.trim()), [])) {
        return { ok: false, refused: 'Refused — hindsight bias detected. A persistent profile bias may only use facts knowable before entry.' };
    }
    if (affectsRiskRules && !traderConfirmed) {
        return {
            ok: false,
            requiresTraderConfirmation: true,
            refused: 'Refused — modifying risk rules in persistent trader profile requires explicit trader confirmation.',
        };
    }
    return { ok: true };
};
