/** Rules the model has proposed. The trader confirms or dismisses each one on a card, and can take a confirmed one back for a minute. */

import { getActiveUsername } from '../../../utils/activeUser';
import { readAllRules, saveRules, type ActiveTradingRule } from './activeRules';
import { patternKeyOf } from './candidateLessons';
import { checkRulePromotionEligibility } from './promotionChecks';
import type { ReviewQuadrant } from './quadrant';

const DAY_MS = 86_400_000;
const DEFAULT_TTL_DAYS = 14;
const DEFAULT_TTL_TRADES = 20;
const MAX_PENDING = 200;
const REVERT_WINDOW_MS = 60_000;

export interface RuleProposal {
    id: string;
    patternKey: string;
    title: string;
    when: string;
    action: string;
    direction: 'tighten' | 'loosen';
    quadrant: ReviewQuadrant;
    knowableAtEntry: string[];
    visibleOnlyAfterResolution: string[];
    tradeIds: string[];
    ttlDays: number;
    ttlTrades: number;
    reason: string;
    createdAt: string;
}

type RuleDecision = 'confirmed' | 'dismissed';

const pending = new Map<string, RuleProposal>();
const decisions = new Map<string, RuleDecision>();
/** When the revert button of a confirmed rule goes away, by proposal id. */
const revertDeadlines = new Map<string, number>();

/** Checks a proposal and keeps it for the trader's answer. It replaces an open one about the same pattern. */
export const proposeRuleChange = (input: {
    patternKey: string;
    title?: string;
    when: string;
    action: string;
    direction: 'tighten' | 'loosen';
    quadrant: ReviewQuadrant;
    knowableAtEntry: string[];
    visibleOnlyAfterResolution: string[];
    tradeIds: string[];
    reason: string;
    ttlDays?: number;
    ttlTrades?: number;
}): { ok: true; proposal: RuleProposal } | { ok: false; refused: string } => {
    const eligible = checkRulePromotionEligibility(input);
    if (!eligible.ok) return eligible;
    const when = input.when.trim();
    const action = input.action.trim();
    const reason = input.reason.trim();
    if (!when) return { ok: false, refused: 'Refused — a rule needs a non-blank "when" condition.' };
    if (!action) return { ok: false, refused: 'Refused — a rule needs a non-blank "action".' };
    if (!reason) return { ok: false, refused: 'Refused — a rule needs a non-blank reason.' };

    const proposal: RuleProposal = {
        id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        patternKey: patternKeyOf(input.patternKey),
        title: input.title?.trim() || when,
        when,
        action,
        direction: input.direction,
        quadrant: input.quadrant,
        knowableAtEntry: [...input.knowableAtEntry],
        visibleOnlyAfterResolution: [...input.visibleOnlyAfterResolution],
        tradeIds: [...new Set(input.tradeIds.filter(Boolean))],
        ttlDays: input.ttlDays ?? DEFAULT_TTL_DAYS,
        ttlTrades: input.ttlTrades ?? DEFAULT_TTL_TRADES,
        reason,
        createdAt: new Date().toISOString(),
    };
    for (const { id, patternKey } of openRuleProposals()) {
        if (patternKey === proposal.patternKey) pending.delete(id);
    }
    pending.set(proposal.id, proposal);
    for (const { id } of openRuleProposals().slice(0, -MAX_PENDING)) pending.delete(id);
    return { ok: true, proposal };
};

export const openRuleProposals = (): RuleProposal[] => [...pending.values()];

/** An open proposal by its id or its pattern, or the oldest one when neither is given. */
export const pendingRuleProposal = (idOrPattern?: string): RuleProposal | undefined =>
    idOrPattern === undefined
        ? openRuleProposals()[0]
        : pending.get(idOrPattern) ?? openRuleProposals().find(p => p.patternKey === patternKeyOf(idOrPattern));

/** What the trader decided since the app started. */
export const ruleProposalStateOf = (id: string): RuleDecision | undefined => decisions.get(id);

const decisionsKey = (username: string): string => `active_trading_rules_v1_${username}_decisions`;

const readDecisions = (username: string): Record<string, RuleDecision> => {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(decisionsKey(username)) ?? '{}');
        return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, RuleDecision> : {};
    } catch {
        return {};
    }
};

/** What the trader decided, also before a restart. */
export const readRuleDecision = (id: string, username = getActiveUsername()): RuleDecision | undefined => readDecisions(username)[id];

/** Saved, or else the card of a dismissed rule would come back after a restart. */
const decide = (id: string, decision: RuleDecision, username: string): void => {
    pending.delete(id);
    decisions.set(id, decision);
    try {
        localStorage.setItem(decisionsKey(username), JSON.stringify({ ...readDecisions(username), [id]: decision }));
    } catch { /* storage is full or blocked: the decision holds until a restart */ }
};

/** The trader said yes: the rule is active from now, and can be taken back for a minute. */
export const confirmRuleProposal = (
    id: string, tradeCount: number, username = getActiveUsername(), nowMs = Date.now(),
): ActiveTradingRule | undefined => {
    const proposal = pending.get(id);
    if (!proposal || decisions.has(id)) return undefined;
    const { title, when, action, direction, patternKey, tradeIds, quadrant, knowableAtEntry, ttlDays, ttlTrades } = proposal;
    const rule: ActiveTradingRule = {
        id,
        title,
        when,
        action,
        direction,
        patternKey,
        tradeIds: [...tradeIds],
        quadrant,
        knowableAtEntry: [...knowableAtEntry],
        confirmedAtMs: nowMs,
        confirmedTradeCount: tradeCount,
        ttlDays,
        ttlTrades,
        expiresAtMs: nowMs + ttlDays * DAY_MS,
        status: 'active',
    };
    saveRules(username, [...readAllRules(username), rule]);
    decide(id, 'confirmed', username);
    revertDeadlines.set(id, nowMs + REVERT_WINDOW_MS);
    return rule;
};

export const dismissRuleProposal = (id: string, username = getActiveUsername()): boolean => {
    if (!pending.has(id)) return false;
    decide(id, 'dismissed', username);
    return true;
};

/** How long a confirmed rule can still be taken back. Undefined when it no longer can. */
export const ruleProposalRevertOf = (id: string, nowMs = Date.now()): { msLeft: number } | undefined => {
    const msLeft = (revertDeadlines.get(id) ?? 0) - nowMs;
    return msLeft > 0 ? { msLeft } : undefined;
};

/** False when it was too late. */
export const revertRuleProposal = (id: string, username = getActiveUsername()): boolean => {
    if (!ruleProposalRevertOf(id)) return false;
    saveRules(username, readAllRules(username).filter(rule => rule.id !== id));
    revertDeadlines.delete(id);
    return true;
};

/** Brings back the card of a saved chat after a restart. */
export const seedRuleProposalForHydration = (proposal: RuleProposal, decision?: RuleDecision): void => {
    if (decision) decisions.set(proposal.id, decision);
    else pending.set(proposal.id, proposal);
};

export const clearRuleProposalsForTests = (): void => {
    pending.clear();
    decisions.clear();
    revertDeadlines.clear();
};
