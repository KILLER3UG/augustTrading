/** The trading rules the trader has confirmed. Each one ends after some days or some trades, whichever comes first. */

import { harnessTurn } from '../../../utils/harnessMarks';
import type { ReviewQuadrant } from './quadrant';

const DAY_MS = 86_400_000;

export interface ActiveTradingRule {
    /** Same as the id of the proposal it came from. */
    id: string;
    title: string;
    when: string;
    action: string;
    direction: 'tighten' | 'loosen';
    patternKey: string;
    tradeIds: string[];
    quadrant: ReviewQuadrant;
    knowableAtEntry: string[];
    confirmedAtMs: number;
    /** How many trades were in the journal then. */
    confirmedTradeCount: number;
    ttlDays: number;
    ttlTrades: number;
    expiresAtMs: number;
    status: 'active' | 'expired';
    expiredReason?: string;
}

const rulesKey = (username: string): string => `active_trading_rules_v1_${username}`;

/** Every saved rule, ended ones too. */
export const readAllRules = (username: string): ActiveTradingRule[] => {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(rulesKey(username)) ?? '[]');
        return Array.isArray(saved) ? saved as ActiveTradingRule[] : [];
    } catch {
        return [];
    }
};

export const saveRules = (username: string, rules: ActiveTradingRule[]): void => {
    try {
        localStorage.setItem(rulesKey(username), JSON.stringify(rules));
    } catch { /* storage is full or blocked: the rules stay as they were */ }
};

export const isRuleExpired = (rule: ActiveTradingRule, tradeCount: number, nowMs: number): { expired: boolean; reason?: string } => {
    if (nowMs > rule.expiresAtMs) {
        return { expired: true, reason: `Time-to-live elapsed (${rule.ttlDays} days after confirmation) — the rule expired without renewed evidence.` };
    }
    if (tradeCount - rule.confirmedTradeCount >= rule.ttlTrades) {
        return { expired: true, reason: `Trade-to-live elapsed (${rule.ttlTrades} trades since confirmation) — the rule expired without renewed evidence.` };
    }
    return { expired: false };
};

/** Marks the rules that have ended, saves that, and returns all rules. */
export const pruneExpiredRules = (username: string, tradeCount: number, nowMs = Date.now()): ActiveTradingRule[] => {
    const saved = readAllRules(username);
    const rules = saved.map((rule): ActiveTradingRule => {
        const { expired, reason } = isRuleExpired(rule, tradeCount, nowMs);
        return rule.status === 'active' && expired ? { ...rule, status: 'expired', expiredReason: reason } : rule;
    });
    if (rules.some((rule, i) => rule !== saved[i])) saveRules(username, rules);
    return rules;
};

export const readActiveRules = (username: string, tradeCount: number, nowMs = Date.now()): ActiveTradingRule[] =>
    pruneExpiredRules(username, tradeCount, nowMs).filter(rule => rule.status === 'active');

/** The active rules as the model reads them each turn. Empty when there are none. */
export const formatActiveRulesContextSummary = (username: string, tradeCount: number, nowMs = Date.now()): string => {
    const lines = readActiveRules(username, tradeCount, nowMs).map(rule => {
        const daysLeft = Math.max(0, Math.ceil((rule.expiresAtMs - nowMs) / DAY_MS));
        const tradesLeft = Math.max(0, rule.ttlTrades - (tradeCount - rule.confirmedTradeCount));
        return `- ${rule.title} [${rule.direction}] when ${rule.when}; then ${rule.action}. TTL ${daysLeft}d / ${tradesLeft} trades remain.`;
    });
    return lines.length > 0 ? `Active trading rules (learned, trader-confirmed):\n${lines.join('\n')}` : '';
};

export const formatRuleAppliedForModel = (rule: ActiveTradingRule): string => harnessTurn(
    `[RULE APPLIED — the app, not the trader] The trader CONFIRMED your proposed rule "${rule.title}":`
    + ` when ${rule.when}; then ${rule.action} (${rule.direction}).`
    + ` It is active for ${rule.ttlDays} days / ${rule.ttlTrades} new trades from confirmation.`
    + ` A revert is the trader's call; do not re-propose the same rule without new evidence.`,
);

export const formatRuleRevertedForModel = ({ title, when, action }: Pick<ActiveTradingRule, 'title' | 'when' | 'action'>): string => harnessTurn(
    `[RULE REVERTED — the app, not the trader] The trader reverted the confirmed rule "${title}":`
    + ` when ${when}; then ${action}.`
    + ` It no longer applies; do not re-propose the same rule without something new.`,
);
