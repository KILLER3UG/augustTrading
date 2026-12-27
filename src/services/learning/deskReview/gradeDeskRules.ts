/**
 * Decides which of August's own rules to adopt or retire, from the calls graded after each rule was written.
 *
 * Money decides, not the hit rate: with a 2R target, one win in three already breaks even. The hit rate is used only
 * when too few calls have a result in R. A rule also needs to be beyond what chance explains (95%).
 */
import { getActiveUsername } from '../../../utils/activeUser';
import { caseInSituation, type TradeCase } from '../caseBook/tradeCase';
import { readDeskRules, writeDeskRules, type DeskRule, type DeskRuleAction, type DeskRuleStatus } from './deskRules';

/** Graded calls needed before a rule is judged. */
const RULE_MIN_N = 8;
/** Used with the hit rate: skip when it is surely below the first, take when it is surely above the second. */
export const SKIP_ADOPT_UPPER = 0.45;
export const TAKE_ADOPT_LOWER = 0.55;
/** A rule with too few calls by then is retired. */
const RULE_UNTESTED_MS = 30 * 86_400_000;
/** A rule still undecided by then is retired. */
const RULE_INCONCLUSIVE_MS = 60 * 86_400_000;

/** The range the true rate of `k` out of `n` lies in, 95% sure (Wilson). */
export const wilson = (k: number, n: number, z = 1.96): { lower: number; upper: number } => {
    if (n <= 0) return { lower: 0, upper: 1 };
    const p = k / n;
    const z2 = z * z;
    const denom = 1 + z2 / n;
    const centre = (p + z2 / (2 * n)) / denom;
    const half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / denom;
    return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) };
};

export interface RuleTransition {
    rule: DeskRule;
    from: DeskRuleStatus;
    to: DeskRuleStatus;
    reason: string;
}

interface Tally { n: number; worked: number; rs: number[] }

/** Counts the graded calls in this situation after the given time. */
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

/** Student's t for 95%. The fewer the calls, the wider the range. */
const T95 = [12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export const tCrit95 = (df: number): number => (df >= 1 && df <= 30 ? T95[df - 1] : 1.96);

/** The range the true average lies in, 95% sure. */
export const meanRBounds = (rs: readonly number[]): { mean: number; lower: number; upper: number } => {
    const k = rs.length;
    const mean = k ? rs.reduce((s, x) => s + x, 0) / k : 0;
    if (k < 2) return { mean, lower: -Infinity, upper: Infinity };
    const sd = Math.sqrt(rs.reduce((s, x) => s + (x - mean) ** 2, 0) / (k - 1));
    const half = tCrit95(k - 1) * sd / Math.sqrt(k);
    return { mean, lower: mean - half, upper: mean + half };
};

/** Null when there are too few calls to say. */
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

/** Works out the rule's new state without saving it. */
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

    // An adopted rule is watched too, because the market can change.
    const post = tally(cases, rule.situation, rule.adoptedAt ?? rule.createdAt);
    next = { ...next, postN: post.n, postWorked: post.worked };
    const pj = judge(post, rule.action);
    if (pj?.refutes) return retire(`evidence flipped after adoption: ${pj.ev}`);
    return { rule: next, transition: null };
};

/** Grades every live rule, saves the result and returns the rules that changed state. */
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
