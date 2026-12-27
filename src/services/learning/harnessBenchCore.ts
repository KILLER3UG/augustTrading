/**
 * harnessBenchCore — the pure half of `npm run bench:harness`: the parts of
 * the learning loop and the harness that can be measured WITHOUT a model.
 *
 *   recallSignal  Does the graded record of similar cases predict how the
 *                 next case goes? If it does not, the recall hold shows the
 *                 seat noise and costs a round. Brier of the similar-case rate
 *                 vs the plain base rate, on the cases the hold would fire for,
 *                 at the shipped similarity floor and a stricter one (O-154).
 *   simulateRules Run the shadow test (deskRules › gradeDeskRule, unchanged)
 *                 over a case stream with stand-in weekly proposals. Did the
 *                 rules it ADOPTED keep their edge out of sample — would the
 *                 skips it put in force have removed losers?
 *   replayTrigger Run a standing trigger (triggerCore › stepTrigger,
 *                 unchanged) over a 5m tape. How often does it wake the desk,
 *                 how much of that is a whipsaw, and does price follow through?
 *   digest        Synthetic long conversations compacted with the dropped-turn
 *                 digest on vs off: how many decisions survive, at what cost.
 *
 * Everything decision-making here is the shipped code; only the inputs are
 * replayed. What a stand-in stream says is about the MECHANISM; the owner's
 * own case book (exported backup, `--backup`) is the evidence.
 */
import type { ChatMessage } from '../providers/GenericProviderService';
import { RECALL_HOLD_MIN_CASES } from './caseBook/recallHold';
import { caseSimilarity, MIN_SIMILARITY, recordDiffersFromBase, shrunkRecordRate } from './caseBook/similarCases';
import { situationTable } from './caseBook/situationTable';
import { caseInSituation, coinOf, type TradeCase } from './caseBook/tradeCase';
import type { DeskRule } from './deskReview/deskRules';
import { gradeDeskRule } from './deskReview/gradeDeskRules';
import { stepTrigger, TRIGGER_COOLDOWN_MS, type StandingTrigger, type TriggerCondition, type TriggerObservation } from '../trade/triggerCore';
import { atrSeries } from '../trade/chartIndicators';

// ── recall signal ─────────────────────────────────────────────────────────

export interface StreamCase {
    case: TradeCase;
    /** When the outcome became knowable — the record only holds earlier ones. */
    resolvedAt: number;
}

export interface RecallSignalRow {
    index: number;
    worked: 0 | 1;
    /** Laplace-smoothed hit rate of the similar cases shown. */
    pRecord: number;
    /** Laplace-smoothed hit rate of every earlier case in that direction. */
    pBase: number;
    n: number;
}

export interface RecallSignalResult {
    minSimilarity: number;
    graded: number;
    held: number;
    rows: RecallSignalRow[];
    brierRecord: number | null;
    brierBase: number | null;
}

const laplace = (k: number, n: number): number => (k + 1) / (n + 2);
const mean = (xs: readonly number[]): number | null => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** For each graded case in time order: would the hold fire, and how well did
 *  the record it shows predict the outcome? `minSimilarity` defaults to the
 *  shipped floor; the hold threshold and the 30-case cap are the shipped ones. */
export const recallSignal = (
    stream: readonly StreamCase[],
    minSimilarity: number = MIN_SIMILARITY,
    minCases: number = RECALL_HOLD_MIN_CASES,
    /** O-154 candidate: hold only when the record differs from the base rate. */
    requireDiffers = false,
    /** O-154 addendum: shrink the record's rate toward the base rate with a
     *  prior of this many cases (0 = the raw Laplace rate). */
    shrinkPrior = 0,
): RecallSignalResult => {
    const ordered = [...stream].sort((a, b) => a.case.at - b.case.at);
    const rows: RecallSignalRow[] = [];
    let graded = 0;
    ordered.forEach((s, index) => {
        const c = s.case;
        if (c.worked === null) return;
        graded += 1;
        const record = ordered.filter(o => o.resolvedAt < c.at && o.case.worked !== null).map(o => o.case);
        const query = { coin: c.coin, dir: c.dir, situation: c.situation };
        const similar = record
            .map(r => ({ r, sim: caseSimilarity(r, query) }))
            .filter(x => x.sim >= minSimilarity)
            .sort((a, b) => b.sim - a.sim || b.r.at - a.r.at)
            .slice(0, 30)
            .map(x => x.r);
        if (similar.length < minCases) return;
        const sameDir = record.filter(r => r.dir === c.dir);
        if (requireDiffers && !recordDiffersFromBase(
            { worked: similar.filter(r => r.worked).length, n: similar.length },
            { worked: sameDir.filter(r => r.worked).length, n: sameDir.length },
        )) return;
        rows.push({
            index,
            worked: c.worked ? 1 : 0,
            pRecord: shrinkPrior > 0
                ? shrunkRecordRate(
                    { worked: similar.filter(r => r.worked).length, n: similar.length },
                    { worked: sameDir.filter(r => r.worked).length, n: sameDir.length },
                    shrinkPrior,
                )
                : laplace(similar.filter(r => r.worked).length, similar.length),
            pBase: laplace(sameDir.filter(r => r.worked).length, sameDir.length),
            n: similar.length,
        });
    });
    return {
        minSimilarity,
        graded,
        held: rows.length,
        rows,
        brierRecord: mean(rows.map(r => (r.pRecord - r.worked) ** 2)),
        brierBase: mean(rows.map(r => (r.pBase - r.worked) ** 2)),
    };
};

// ── rules: the shadow test over a stream ──────────────────────────────────

export interface RulesSimOptions {
    /** First proposal this long after the stream starts (a record to read). */
    warmupMs?: number;
    proposeEveryMs?: number;
    gradeEveryMs?: number;
    /** Stand-in proposals: rows at/under this hit rate → skip, at/over 1−x → take. */
    proposeEdge?: number;
    maxPerProposal?: number;
}

export interface RulesSimResult {
    proposed: number;
    adopted: number;
    retired: Record<string, number>;
    rules: DeskRule[];
    /** Every graded case after warm-up with an R: what it made, and whether an
     *  ADOPTED skip rule covered it at its decision time. */
    affected: { index: number; r: number; skipped: boolean; worked: boolean }[];
    /** Hit rate of the cases adopted TAKE rules covered, vs all cases then. */
    take: { n: number; worked: number; baseN: number; baseWorked: number };
}

const retireKind = (reason: string | undefined): string => (reason ?? 'unknown').split(':')[0].trim();

/** Replays the review→shadow→adopt/retire pipeline. Stand-in proposals replace
 *  the model's choice (the model's proposals are what bench:learning runs);
 *  the grading is gradeDeskRule itself. */
export const simulateRules = (stream: readonly StreamCase[], opts: RulesSimOptions = {}): RulesSimResult => {
    const DAY = 86_400_000;
    const warmup = opts.warmupMs ?? 21 * DAY;
    const proposeEvery = opts.proposeEveryMs ?? 7 * DAY;
    const gradeEvery = opts.gradeEveryMs ?? DAY;
    const edge = opts.proposeEdge ?? 0.4;
    const maxPer = opts.maxPerProposal ?? 2;
    const ordered = [...stream].sort((a, b) => a.case.at - b.case.at);
    if (ordered.length === 0) return { proposed: 0, adopted: 0, retired: {}, rules: [], affected: [], take: { n: 0, worked: 0, baseN: 0, baseWorked: 0 } };
    const start = ordered[0].case.at;
    const end = Math.max(...ordered.map(s => s.resolvedAt));
    let rules: DeskRule[] = [];
    let nextPropose = start + warmup;
    let proposed = 0;
    let adopted = 0;
    const retired: Record<string, number> = {};
    for (let now = start + warmup; now <= end; now += gradeEvery) {
        const record = ordered.filter(s => s.resolvedAt <= now).map(s => s.case);
        rules = rules.map(r => {
            const g = gradeDeskRule(r, record, now);
            if (g.transition?.to === 'adopted') adopted += 1;
            if (g.transition?.to === 'retired') retired[retireKind(g.rule.retiredReason)] = (retired[retireKind(g.rule.retiredReason)] ?? 0) + 1;
            return g.rule;
        });
        if (now >= nextPropose) {
            nextPropose = now + proposeEvery;
            const live = rules.filter(r => r.status !== 'retired');
            const table = situationTable(record.filter(c => c.at > now - 90 * DAY && c.worked !== null));
            let added = 0;
            for (const row of table) {
                if (added >= maxPer || live.length + added >= 12) break;
                if (live.some(r => r.situation === row.key)) continue;
                const rate = row.worked / row.n;
                const action = rate <= edge ? 'skip' : rate >= 1 - edge ? 'take' : null;
                if (!action) continue;
                rules.push({ id: `sim-${proposed}`, situation: row.key, action, why: 'stand-in proposal', createdAt: now, status: 'shadow', n: 0, worked: 0 });
                proposed += 1;
                added += 1;
            }
        }
    }
    const inForce = (r: DeskRule, at: number): boolean =>
        r.adoptedAt !== undefined && r.adoptedAt < at && (r.retiredAt === undefined || r.retiredAt > at);
    const covers = (r: DeskRule, c: TradeCase): boolean => caseInSituation(c, r.situation);
    const affected: RulesSimResult['affected'] = [];
    const take = { n: 0, worked: 0, baseN: 0, baseWorked: 0 };
    ordered.forEach((s, index) => {
        const c = s.case;
        if (c.at < start + warmup || c.worked === null) return;
        const skipped = rules.some(r => r.action === 'skip' && inForce(r, c.at) && covers(r, c));
        if (typeof c.r === 'number') affected.push({ index, r: c.r, skipped, worked: c.worked });
        const anyTake = rules.some(r => r.action === 'take' && inForce(r, c.at));
        if (anyTake) {
            take.baseN += 1;
            if (c.worked) take.baseWorked += 1;
            if (rules.some(r => r.action === 'take' && inForce(r, c.at) && covers(r, c))) {
                take.n += 1;
                if (c.worked) take.worked += 1;
            }
        }
    });
    return { proposed, adopted, retired, rules, affected, take };
};

// ── triggers: replay on a 5m tape ─────────────────────────────────────────

export interface Bar5m { time: number; open: number; high: number; low: number; close: number }

export interface TriggerReplayFire {
    at: number;
    /** The bar the fire is measured FROM: the bar that printed the mark, or —
     *  for a close-confirmed cross — the bar whose close confirmed it. */
    barIndex: number;
    detail: string;
}

/** Marks inside one bar, in the order price most plausibly printed them. */
export const intrabarMarks = (b: Bar5m): number[] =>
    b.close >= b.open ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close];

/**
 * Step one trigger through a 5m tape from `armedAt` to `expiresAt`, four marks
 * per bar. `cooldown: false` replays the same trigger with the cooldown
 * disabled — the count it would have woken the desk without it.
 * `range` supplies the last completed session range for session_sweep.
 */
export const replayTrigger = (
    condition: TriggerCondition,
    bars: readonly Bar5m[],
    armedAt: number,
    expiresAt: number,
    opts: { cooldown?: boolean; range?: (nowMs: number) => TriggerObservation['range'] } = {},
): TriggerReplayFire[] => {
    let t: StandingTrigger = { id: 'bench', condition, instruction: 'bench', createdAt: armedAt, expiresAt, fires: 0, state: {} };
    const fires: TriggerReplayFire[] = [];
    // ATR(14) over the SAME 5m tape, bar-aligned — the clearance filter the
    // shipped triggerCore applies to a close-confirmed cross.
    const atr = atrSeries(bars.map(b => b.high), bars.map(b => b.low), bars.map(b => b.close), 14);
    bars.forEach((b, barIndex) => {
        if (b.time < armedAt || b.time >= expiresAt) return;
        // While bar i prints, the last CLOSED 5m bar is i−1.
        const prev = barIndex > 0 ? bars[barIndex - 1] : null;
        const close5m = prev ? { time: prev.time, close: prev.close } : null;
        const byClose = condition.kind === 'price_cross' && condition.confirm !== 'touch';
        intrabarMarks(b).forEach((mark, k) => {
            const nowMs = b.time + k * 75_000;
            const step = stepTrigger(t, {
                nowMs, mark, close5m,
                atr5m: byClose && prev ? atr[barIndex - 1] ?? null : null,
                range: opts.range?.(nowMs) ?? null,
            });
            t = { ...t, state: step.state };
            if (step.fire) {
                fires.push({ at: nowMs, barIndex: byClose ? barIndex - 1 : barIndex, detail: step.fire.detail });
                t = { ...t, fires: t.fires + 1, ...(opts.cooldown === false ? {} : { lastFiredAt: nowMs }) };
            }
        });
    });
    return fires;
};

/** After a price_cross fire: did price trade back through the level within
 *  `bars` bars (a whipsaw), and the signed move in the cross direction after
 *  `horizonBars`, in ATR. */
export const crossFollowThrough = (
    bars: readonly Bar5m[],
    fire: TriggerReplayFire,
    level: number,
    side: 'above' | 'below',
    atr: number,
    whipsawBars = 6,
    horizonBars = 12,
): { whipsaw: boolean; closeBack: boolean; moveAtr: number | null } => {
    const after = bars.slice(fire.barIndex + 1, fire.barIndex + 1 + whipsawBars);
    const whipsaw = after.some(b => (side === 'above' ? b.low < level : b.high > level));
    // Diagnostic, not the declared line: a 5m CLOSE back through the level.
    const closeBack = after.some(b => (side === 'above' ? b.close < level : b.close > level));
    const at = bars[fire.barIndex + horizonBars];
    if (!at || !(atr > 0)) return { whipsaw, closeBack, moveAtr: null };
    const signed = side === 'above' ? at.close - level : level - at.close;
    return { whipsaw, closeBack, moveAtr: signed / atr };
};

// ── digest: synthetic conversations ───────────────────────────────────────

export interface SyntheticConversation {
    messages: ChatMessage[];
    /** One distinctive number per decision the conversation made. */
    facts: string[];
}

/** A long desk conversation: every turn reads a bulky market packet (a
 *  re-readable read) and then decides (emit_signal or watch_price) with a
 *  distinctive level. The decisions are what the digest is meant to keep. */
export const syntheticConversation = (turns: number, seed = 1): SyntheticConversation => {
    let a = seed >>> 0;
    const rnd = (): number => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const messages: ChatMessage[] = [{ role: 'system', content: 'You are the desk.' }];
    const facts: string[] = [];
    const coins = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'AVAX'];
    for (let i = 0; i < turns; i++) {
        const coin = coins[i % coins.length];
        const level = (1000 + Math.floor(rnd() * 90_000) + i / 100 + 0.0071).toFixed(4);
        facts.push(level);
        messages.push({ role: 'user', content: `What's the play on ${coin} now? (turn ${i + 1})` });
        const readId = `r${i}`;
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: readId, type: 'function', function: { name: 'get_market_packet', arguments: JSON.stringify({ symbol: `${coin}USDT` }) } }] } as ChatMessage);
        const rows = Array.from({ length: 60 }, (_, k) => `${coin} 1h bar ${k}: O${(rnd() * 1000).toFixed(2)} H${(rnd() * 1000).toFixed(2)} L${(rnd() * 1000).toFixed(2)} C${(rnd() * 1000).toFixed(2)}`).join('\n');
        messages.push({ role: 'tool', tool_call_id: readId, name: 'get_market_packet', content: rows } as ChatMessage);
        const decId = `d${i}`;
        const decision = i % 2 === 0
            ? { name: 'emit_signal', args: { symbol: `${coin}USDT`, direction: 'long', entry: Number(level), stop: Number(level) * 0.99, target: Number(level) * 1.02 } }
            : { name: 'watch_price', args: { symbol: `${coin}USDT`, price: Number(level), note: 'reclaim check' } };
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: decId, type: 'function', function: { name: decision.name, arguments: JSON.stringify(decision.args) } }] } as ChatMessage);
        messages.push({ role: 'tool', tool_call_id: decId, name: decision.name, content: 'ok' } as ChatMessage);
        messages.push({ role: 'assistant', content: `Done — ${decision.name === 'emit_signal' ? 'signal logged' : 'watch armed'} on ${coin}.` });
    }
    messages.push({ role: 'user', content: 'Summarise what we decided today, with the levels.' });
    return { messages, facts };
};

/** Fraction of facts still present anywhere in what would be sent. */
export const factSurvival = (messages: readonly ChatMessage[], facts: readonly string[]): number => {
    if (facts.length === 0) return 1;
    const text = JSON.stringify(messages);
    return facts.filter(f => text.includes(f)).length / facts.length;
};

export { coinOf, TRIGGER_COOLDOWN_MS };
