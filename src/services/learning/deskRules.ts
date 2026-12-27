/**
 * deskRules — rules the desk writes for itself, shadow-tested on the tape.
 *
 * A review (learning/deskReview) may propose "skip <situation>" or "take
 * <situation>". The proposal does NOT go live: it starts as a SHADOW rule and
 * is graded FORWARD on the cases that land in that situation after it was
 * written (learning/caseBook). Code, not the model, decides the transition:
 *
 *   shadow  → adopted   EXPECTANCY first: when RULE_MIN_N+ forward cases carry
 *                       an R, a skip rule is adopted when the 95% UPPER bound
 *                       of their mean R is below 0 (the situation reliably
 *                       loses money), a take rule when the LOWER bound is
 *                       above 0. A hit rate alone cannot decide this: a 2R
 *                       target breaks even at 33%, and `npm run bench:harness`
 *                       showed hit-rate adoption switching off a situation
 *                       that made +0.03R (O-157). Cases with no R (scanner
 *                       picks, level-less skips) fall back to the Wilson bound
 *                       of the hit rate (skip < 0.45, take > 0.55): a signed
 *                       move breaks even near 50%.
 *   shadow  → retired   refuted by the same bounds the other way, untested
 *                       after 30 days, or still inconclusive after 60.
 *   adopted → retired   the post-adoption evidence flips (the market moved
 *                       on), or the trader vetoes it in chat (`desk_rules`).
 *
 * An ADOPTED rule is context, never a gate: it rides the desk turn and the
 * recall hold so the seat weighs it, and a trade the trader asks for is still
 * the trader's. Every adopt/retire is written to the autonomy ledger, so the
 * activity feed shows what the desk taught itself and when it unlearned it.
 *
 * NOT the same store as `tradeRules/`'s ActiveTradingRule: those are
 * trade-review lessons the trader confirms by tap, with a TTL. These are
 * situation rules graded on every case the desk sees (signals, skips,
 * scanner picks), adopted and retired by evidence alone.
 *
 * STORAGE. `desk_rules_v1:<user>` in localStorage, one JSON envelope.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { caseInSituation, type TradeCase } from './caseBook/tradeCase';

export type DeskRuleAction = 'skip' | 'take';
export type DeskRuleStatus = 'shadow' | 'adopted' | 'retired';

export interface DeskRule {
    id: string;
    /** A caseBook situation key: `dir · regime · session[ · playbook]`. */
    situation: string;
    action: DeskRuleAction;
    why: string;
    createdAt: number;
    status: DeskRuleStatus;
    adoptedAt?: number;
    retiredAt?: number;
    retiredReason?: string;
    /** Forward evidence at the last grading: cases after createdAt. */
    n: number;
    worked: number;
    /** Post-adoption evidence: cases after adoptedAt. */
    postN?: number;
    postWorked?: number;
    /** Mean R of the forward cases that carry one, when any do. */
    avgR?: number | null;
}

export const RULE_MIN_N = 8;
export const SKIP_ADOPT_UPPER = 0.45;
export const TAKE_ADOPT_LOWER = 0.55;
export const RULE_UNTESTED_MS = 30 * 86_400_000;
export const RULE_INCONCLUSIVE_MS = 60 * 86_400_000;
const RULES_CAP = 40;
const LIVE_CAP = 12;

export const deskRulesKey = (user: string): string => `desk_rules_v1:${(user || 'default').trim() || 'default'}`;

/** Wilson score interval (95%) for k successes in n trials. */
export const wilson = (k: number, n: number, z = 1.96): { lower: number; upper: number } => {
    if (n <= 0) return { lower: 0, upper: 1 };
    const p = k / n;
    const z2 = z * z;
    const denom = 1 + z2 / n;
    const centre = (p + z2 / (2 * n)) / denom;
    const half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / denom;
    return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
};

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

const writeDeskRules = (rules: DeskRule[], user: string): boolean => {
    // Live rules are never dropped for room; the oldest retired go first.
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

export interface RuleProposalInput {
    situation: string;
    action: DeskRuleAction;
    why: string;
}

/** Stage a shadow rule. Refused when the same situation+action is already
 *  live, when the opposite action is live for that situation, or when the
 *  live set is full — the refusal says which. */
export const proposeDeskRule = (
    input: RuleProposalInput,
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

export interface RuleTransition {
    rule: DeskRule;
    from: DeskRuleStatus;
    to: DeskRuleStatus;
    reason: string;
}

interface Tally { n: number; worked: number; rs: number[] }

const tally = (cases: readonly TradeCase[], situation: string, after: number): Tally => {
    let n = 0;
    let worked = 0;
    const rs: number[] = [];
    for (const c of cases) {
        if (c.at <= after || c.worked === null || !caseInSituation(c, situation)) continue;
        n += 1;
        if (c.worked) worked += 1;
        if (typeof c.r === 'number' && Number.isFinite(c.r)) rs.push(c.r);
    }
    return { n, worked, rs };
};

/** Two-sided 95% Student-t critical value: small samples get wider bounds. */
const T95 = [12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export const tCrit95 = (df: number): number => (df >= 1 && df <= 30 ? T95[df - 1] : 1.96);

/** 95% interval of a mean R. */
export const meanRBounds = (rs: readonly number[]): { mean: number; lower: number; upper: number } => {
    const k = rs.length;
    const mean = k ? rs.reduce((s, x) => s + x, 0) / k : 0;
    if (k < 2) return { mean, lower: -Infinity, upper: Infinity };
    const sd = Math.sqrt(rs.reduce((s, x) => s + (x - mean) ** 2, 0) / (k - 1));
    const half = tCrit95(k - 1) * sd / Math.sqrt(k);
    return { mean, lower: mean - half, upper: mean + half };
};

/** What the evidence says about a skip or take rule: supports, refutes, or
 *  neither. Expectancy when RULE_MIN_N+ cases carry an R; hit rate otherwise. */
const judge = (t: Tally, action: DeskRuleAction): { supports: boolean; refutes: boolean; ev: string } | null => {
    if (t.rs.length >= RULE_MIN_N) {
        const b = meanRBounds(t.rs);
        const ev = `avg ${b.mean >= 0 ? '+' : ''}${b.mean.toFixed(2)}R over ${t.rs.length} (95% ${b.lower.toFixed(2)} to ${b.upper.toFixed(2)})`;
        return action === 'skip'
            ? { supports: b.upper < 0, refutes: b.lower > 0, ev }
            : { supports: b.lower > 0, refutes: b.upper < 0, ev };
    }
    if (t.n >= RULE_MIN_N) {
        const w = wilson(t.worked, t.n);
        const ev = `${t.worked}/${t.n} worked`;
        return action === 'skip'
            ? { supports: w.upper < SKIP_ADOPT_UPPER, refutes: w.lower > 0.5, ev }
            : { supports: w.lower > TAKE_ADOPT_LOWER, refutes: w.upper < 0.5, ev };
    }
    return null;
};

/** Grade one rule against the case book. Pure: returns the updated rule and
 *  the transition (if any) without writing. */
export const gradeDeskRule = (
    rule: DeskRule,
    cases: readonly TradeCase[],
    now = Date.now(),
): { rule: DeskRule; transition: RuleTransition | null } => {
    if (rule.status === 'retired') return { rule, transition: null };
    const fwd = tally(cases, rule.situation, rule.createdAt);
    const avgR = fwd.rs.length ? fwd.rs.reduce((s, x) => s + x, 0) / fwd.rs.length : null;
    let next: DeskRule = { ...rule, n: fwd.n, worked: fwd.worked, avgR };
    const pct = (k: number, n: number) => `${k}/${n} worked`;
    const retire = (reason: string): { rule: DeskRule; transition: RuleTransition } => {
        const out: DeskRule = { ...next, status: 'retired', retiredAt: now, retiredReason: reason };
        return { rule: out, transition: { rule: out, from: rule.status, to: 'retired', reason } };
    };

    if (rule.status === 'shadow') {
        const age = now - rule.createdAt;
        const j = judge(fwd, rule.action);
        if (j?.supports) {
            const reason = `shadow test passed: ${j.ev} since it was written`;
            next = { ...next, status: 'adopted', adoptedAt: now, postN: 0, postWorked: 0 };
            return { rule: next, transition: { rule: next, from: 'shadow', to: 'adopted', reason } };
        }
        if (j?.refutes) return retire(`refuted in shadow: ${j.ev}`);
        if (fwd.n < RULE_MIN_N && age >= RULE_UNTESTED_MS) return retire(`untested: only ${fwd.n} case(s) in 30 days`);
        if (age >= RULE_INCONCLUSIVE_MS) return retire(`inconclusive after 60 days: ${pct(fwd.worked, fwd.n)}`);
        return { rule: next, transition: null };
    }

    // adopted: watch for the edge going away.
    const post = tally(cases, rule.situation, rule.adoptedAt ?? rule.createdAt);
    next = { ...next, postN: post.n, postWorked: post.worked };
    const pj = judge(post, rule.action);
    if (pj?.refutes) return retire(`evidence flipped after adoption: ${pj.ev}`);
    return { rule: next, transition: null };
};

/** Grade every live rule, persist, and report the transitions. */
export const advanceDeskRules = (
    cases: readonly TradeCase[],
    user: string = getActiveUsername(),
    now = Date.now(),
): RuleTransition[] => {
    const rules = readDeskRules(user);
    if (rules.length === 0) return [];
    const transitions: RuleTransition[] = [];
    let changed = false;
    const next = rules.map(r => {
        const g = gradeDeskRule(r, cases, now);
        if (g.rule !== r && (g.rule.n !== r.n || g.rule.worked !== r.worked || g.rule.status !== r.status
            || g.rule.postN !== r.postN || g.rule.postWorked !== r.postWorked)) changed = true;
        if (g.transition) transitions.push(g.transition);
        return g.rule;
    });
    if (changed) writeDeskRules(next, user);
    return transitions;
};

/** The trader's veto (or the seat's, on the trader's word). */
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

/** Adopted rules that cover a case's situation (the recall hold reads this). */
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
