/**
 * Rules August writes for itself, such as "skip shorts in a rising market during London".
 *
 * A new rule is only a test (`shadow`). `gradeDeskRules` adopts or retires it on the calls that come after it. An
 * adopted rule is advice August reads before a call. It never blocks a trade the trader asks for.
 *
 * These are not the rules in `tradeRules/`, which come from trade reviews and need the trader's tap.
 */
import { getActiveUsername } from '../../../utils/activeUser';
import { caseInSituation, type TradeCase } from '../caseBook/tradeCase';

export type DeskRuleAction = 'skip' | 'take';
export type DeskRuleStatus = 'shadow' | 'adopted' | 'retired';

export interface DeskRule {
    id: string;
    /** Such as `long · up · London`. See `caseSituationKey`. */
    situation: string;
    action: DeskRuleAction;
    why: string;
    createdAt: number;
    status: DeskRuleStatus;
    adoptedAt?: number;
    retiredAt?: number;
    retiredReason?: string;
    /** Graded calls since the rule was written, and how many of them worked. */
    n: number;
    worked: number;
    /** The same, since the rule was adopted. */
    postN?: number;
    postWorked?: number;
    /** Average result in R since the rule was written, for the calls that had one. */
    avgR?: number | null;
}

const RULES_CAP = 40;
/** Shadow and adopted rules together. */
const LIVE_CAP = 12;

const deskRulesKey = (user: string): string => `desk_rules_v1:${(user || 'default').trim() || 'default'}`;

export const readDeskRules = (user: string = getActiveUsername()): DeskRule[] => {
    try {
        const raw = globalThis.localStorage?.getItem(deskRulesKey(user));
        if (!raw) return [];
        const parsed = JSON.parse(raw) as { rules?: unknown };
        return Array.isArray(parsed.rules)
            ? (parsed.rules as DeskRule[]).filter(r => r && typeof r.id === 'string' && typeof r.situation === 'string')
            : [];
    } catch {
        return [];
    }
};

/** Only retired rules are dropped to make room, the oldest first. */
export const writeDeskRules = (rules: DeskRule[], user: string): boolean => {
    const live = rules.filter(r => r.status !== 'retired');
    const retired = rules.filter(r => r.status === 'retired').sort((a, b) => (b.retiredAt ?? 0) - (a.retiredAt ?? 0));
    const kept = [...live, ...retired].slice(0, Math.max(RULES_CAP, live.length));
    try {
        globalThis.localStorage?.setItem(deskRulesKey(user), JSON.stringify({ v: 1, rules: kept }));
        return true;
    } catch {
        return false;
    }
};

/** Starts a rule as a test. Refused, with the reason, when the situation already has a live rule or the list is full. */
export const proposeDeskRule = (
    input: { situation: string; action: DeskRuleAction; why: string },
    user: string = getActiveUsername(),
    now = Date.now(),
): { ok: true; rule: DeskRule } | { ok: false; reason: string } => {
    const situation = input.situation.trim();
    if (!situation) return { ok: false, reason: 'no situation' };
    if (input.action !== 'skip' && input.action !== 'take') return { ok: false, reason: 'action must be skip or take' };
    const rules = readDeskRules(user);
    const live = rules.filter(r => r.status !== 'retired');
    const clash = live.find(r => r.situation === situation);
    if (clash) {
        return { ok: false, reason: clash.action === input.action
            ? `already ${clash.status}: ${clash.id}`
            : `conflicts with ${clash.status} ${clash.action} rule ${clash.id}` };
    }
    if (live.length >= LIVE_CAP) return { ok: false, reason: `${LIVE_CAP} rules already live — retire one first` };
    const rule: DeskRule = {
        id: `dr-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        situation,
        action: input.action,
        why: input.why.trim().slice(0, 240),
        createdAt: now,
        status: 'shadow',
        n: 0,
        worked: 0,
    };
    return writeDeskRules([...rules, rule], user) ? { ok: true, rule } : { ok: false, reason: 'storage refused the write' };
};

export const retireDeskRule = (
    id: string,
    reason: string,
    user: string = getActiveUsername(),
    now = Date.now(),
): DeskRule | null => {
    const rules = readDeskRules(user);
    const hit = rules.find(r => r.id === id && r.status !== 'retired');
    if (!hit) return null;
    const out: DeskRule = { ...hit, status: 'retired', retiredAt: now, retiredReason: reason.trim().slice(0, 200) || 'retired by the trader' };
    return writeDeskRules(rules.map(r => (r.id === id ? out : r)), user) ? out : null;
};

export const adoptedRulesFor = (
    situation: Pick<TradeCase, 'dir' | 'situation'>,
    user: string = getActiveUsername(),
): DeskRule[] => readDeskRules(user).filter(r => r.status === 'adopted' && caseInSituation(situation, r.situation));

export const deskRuleLine = (r: DeskRule): string => {
    const avg = typeof r.avgR === 'number' ? `, avg ${r.avgR >= 0 ? '+' : ''}${r.avgR.toFixed(2)}R` : '';
    const ev = r.status === 'adopted'
        ? `${r.worked}/${r.n} worked in shadow${avg}${typeof r.postN === 'number' && r.postN > 0 ? `, ${r.postWorked}/${r.postN} since adoption` : ''}`
        : `${r.worked}/${r.n} worked so far${avg}`;
    return `${r.id} [${r.status}] ${r.action.toUpperCase()} ${r.situation} — ${r.why} (${ev})`;
};
