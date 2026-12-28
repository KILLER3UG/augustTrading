'use strict';
/** Daily limits, the session plan and the risk card. */

const { installBrowser, ok, installStorage, loadModule, loadTradeRules } = require('./kit.cjs');

// The daily limits stop new trades. Four of them block; the budget steps and a missing account size only warn. The way
// out is a card that loosens the limit.
const checkSessionGuard = () => {
    installBrowser();
    const sg = loadModule('src/services/validation/SessionGuardService.ts');
    const now = new Date();
    // Half of the time since midnight UTC is always today.
    const halfDayMs = (now.getTime() - sg.utcDayStart(now).getTime()) / 2;
    const iso = (msAgo) => new Date(now.getTime() - msAgo).toISOString();
    const row = (id, msAgo, outcome, extra = {}) => ({
        id, outcome,
        timestamp: iso(msAgo),
        analysis: { createdAt: iso(msAgo) },
        ...extra,
    });
    const EQUITY = 10_000;
    const cfg = { ...sg.DEFAULT_SESSION_GUARD, postLossCooldownMin: 0 };
    ok('session guard: the daily loss limit blocks and names itself',
        (sg.guardEnforcement(sg.assessSession(
            [row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct + 1) })],
            EQUITY, cfg,
        )).block || '').includes('daily loss limit'));
    ok('session guard: the trade cap blocks and names itself',
        (sg.guardEnforcement(sg.assessSession(
            [row('a', halfDayMs, 'WIN'), row('b', halfDayMs, 'LOSS')],
            EQUITY, cfg,
        )).block || '').includes('trade cap'));
    ok('session guard: the streak pause blocks and names itself',
        (sg.guardEnforcement(sg.assessSession(
            [row('a', halfDayMs, 'LOSS'), row('b', halfDayMs, 'LOSS')],
            EQUITY, { ...cfg, maxTradesPerDay: 5 },
        )).block || '').includes('streak pause'));
    ok('session guard: the post-loss cooldown blocks while it runs, not after',
        (sg.guardEnforcement(sg.assessSession(
            [row('a', 10 * 60_000, 'LOSS', { pnlAmount: -1 })],
            EQUITY, { ...cfg, postLossCooldownMin: 240 },
        )).block || '').includes('cooldown')
        && sg.guardEnforcement(sg.assessSession(
            [row('a', 10 * 60_000, 'LOSS', { pnlAmount: -1 })],
            EQUITY, { ...cfg, postLossCooldownMin: 0 },
        )).block === null);
    ok('session guard: a green day with room left does NOT block',
        sg.guardEnforcement(sg.assessSession(
            [row('a', halfDayMs, 'WIN', { pnlAmount: 50 })],
            EQUITY, cfg,
        )).block === null);
    ok('session guard: soft tiers warn, never block',
        (() => {
            const e = sg.guardEnforcement(sg.assessSession(
                [row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct * 0.6) })],
                EQUITY, cfg));
            return e.block === null && e.warnings.length > 0;
        })());
    ok('session guard: an unset equity warns and does NOT block a new log',
        (() => {
            const e = sg.guardEnforcement(sg.assessSession([], 0, cfg));
            return e.block === null && e.warnings.some(w => /equity/i.test(w));
        })());
    ok('session guard: a block never carries warnings (the card prints one or the other)',
        sg.guardEnforcement(sg.assessSession(
            [row('a', halfDayMs, 'LOSS'), row('b', halfDayMs, 'LOSS')],
            EQUITY, cfg,
        )).warnings.length === 0);
    ok('session guard: the config resolves the shipped preset',
        (() => {
            const hs = loadModule('src/utils/harnessSettings.ts');
            const c = hs.getSessionGuardConfig();
            return c.dailyLossLimitPct === sg.DEFAULT_SESSION_GUARD.dailyLossLimitPct
                && c.maxTradesPerDay === sg.DEFAULT_SESSION_GUARD.maxTradesPerDay
                && c.tradeRiskPercent > 0;
        })());
    ok('session guard: the daily standdown LATCHES for the UTC day (F6 — a tighten cannot un-trip it)',
        (() => {
            sg.__clearDailyLatchForTests();
            const trip = sg.assessSession(
                [row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct + 1) })],
                EQUITY, cfg);
            const latched = sg.applyDailyStanddownLatch(trip, cfg);
            // Once stopped, the day stays stopped, even when a smaller risk setting makes the loss look smaller.
            const later = sg.applyDailyStanddownLatch(
                sg.assessSession([row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct - 5) })], EQUITY, cfg),
                cfg);
            return latched.dailyLossHit === true
                && later.dailyLossHit === true
                && later.level === 'standdown'
                && /latched/i.test(later.warnings.join(' '));
        })());
    ok('session guard: a LOOSENED daily-loss limit clears the latch, a tighten keeps it',
        (() => {
            const loosened = sg.applyDailyStanddownLatch(
                sg.assessSession([row('a', halfDayMs, 'LOSS', { pnlAmount: -1 })], EQUITY, cfg),
                { ...cfg, dailyLossLimitPct: cfg.dailyLossLimitPct * 2 });
            sg.__clearDailyLatchForTests();
            sg.applyDailyStanddownLatch(
                sg.assessSession([row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct + 1) })], EQUITY, cfg),
                cfg);
            const tightened = sg.applyDailyStanddownLatch(
                sg.assessSession([row('a', halfDayMs, 'LOSS', { pnlAmount: -1 })], EQUITY, cfg),
                { ...cfg, dailyLossLimitPct: cfg.dailyLossLimitPct / 2 });
            return loosened.dailyLossHit === false
                && tightened.dailyLossHit === true;
        })());
    ok('session guard: the latch does not survive a UTC-day roll',
        (() => {
            sg.__clearDailyLatchForTests();
            sg.applyDailyStanddownLatch(
                sg.assessSession([row('a', halfDayMs, 'LOSS', { pnlAmount: -(EQUITY * cfg.dailyLossLimitPct + 1) })], EQUITY, cfg),
                cfg);
            const tomorrow = new Date(sg.utcDayStart(new Date()).getTime() + 2 * 86_400_000);
            const nextDay = sg.applyDailyStanddownLatch(
                sg.assessSession([], EQUITY, cfg, tomorrow),
                cfg,
                tomorrow);
            sg.__clearDailyLatchForTests();
            return nextDay.dailyLossHit === false && nextDay.level === 'clear';
        })());
};

// A tool may never start a plan or make a rule, and what was only learned afterwards may not become a rule.
const checkSessionPlan = () => {
    const sp = loadModule('src/services/trade/sessionPlan.ts');
    const rl = loadTradeRules();
    const jt = loadModule('src/services/tracking/journalTracking.ts');
    const sc = loadModule('src/services/trade/statsCard.ts');
    installStorage();
    sp.__clearSessionPlansForTests();
    rl.clearRuleProposalsForTests();

    const badPlan = sp.checkSessionPlanProposal({ focusPairs: [], sessionBias: 'Long', invalidations: ['x'], maxTrades: 2, maxLossR: 1, reason: 'r' });
    ok('phase5: session plan refuses an empty focus list', badPlan.ok === false);
    const plan = sp.proposeSessionPlan({ focusPairs: ['BTCUSDT'], sessionBias: 'Selective', invalidations: ['low breaks'], maxTrades: 3, maxLossR: 1.5, reason: 'tight bounds' });
    ok('phase5: a proposed plan is pending, never active', plan.ok === true
        && !!sp.pendingSessionPlan(plan.proposal.dateKey)
        && sp.readActiveSessionPlan('contract-user', plan.proposal.dateKey) === undefined);
    const active = sp.confirmSessionPlan(plan.proposal.id, plan.proposal.dateKey, 'contract-user');
    ok('phase5: only confirm persists the plan; the context sees it', !!active
        && sp.readActiveSessionPlan('contract-user', plan.proposal.dateKey)?.id === plan.proposal.id
        && sp.formatSessionPlanContextSummary('contract-user', plan.proposal.dateKey).includes('max loss 1.5R'));
    sp.markSessionPlanRevertWindow(plan.proposal.id, undefined, 1000);
    ok('phase5: the revert window is 60s, not a permanent second path',
        !!sp.sessionPlanRevertOf(plan.proposal.id, 2000)
        && sp.sessionPlanRevertOf(plan.proposal.id, 61_001) === undefined);

    const n1 = rl.checkRulePromotionEligibility({ tradeIds: ['a'], when: 'regime trend', action: 'tighten', knowableAtEntry: ['regime'] });
    ok('phase5: one trade is never a rule (exact refusal)', n1.ok === false
        && n1.refused === 'Refused — one trade is not a lesson. Recorded as a candidate lesson; promoting a rule requires N >= 2 distinct trades.');
    const hind = rl.checkRulePromotionEligibility({ tradeIds: ['a', 'b'], when: 'after entry it wicked out', action: 'tighten', knowableAtEntry: ['regime'] });
    ok('phase5: hindsight is refused (exact refusal)', hind.ok === false
        && hind.refused === 'Refused — hindsight bias detected. A rule may use only facts knowable at entry, never information visible only after resolution.');
    const excluded = rl.checkRulePromotionEligibility({
        tradeIds: ['a', 'b'], when: 'regime trend', action: 'tighten after a loss',
        knowableAtEntry: ['regime'], visibleOnlyAfterResolution: ['after a loss'],
    });
    ok('phase5: citing an excluded post-resolution fact is also refused', excluded.ok === false);
    ok('phase5: entry-only facts are not mistaken for hindsight',
        rl.detectHindsightBias('HTF structure and R:R 2.1 at entry') === false
        && rl.detectHindsightBias('stopped me out right before reversing') === true);

    const trade = { id: 'p5-a', outcome: 'WIN', analysis: { strategy: 'breakout' } };
    const c1 = rl.recordCandidateLesson({ patternKey: 'Breakout Range', lesson: 'l', when: 'regime', action: 'tighten', direction: 'tighten', quadrant: 'good_call_good_luck', knowableAtEntry: ['regime'], visibleOnlyAfterResolution: [], trade, username: 'contract-user' });
    const c2 = rl.recordCandidateLesson({ patternKey: 'breakout-range', lesson: 'l', when: 'regime', action: 'tighten', direction: 'tighten', quadrant: 'good_call_good_luck', knowableAtEntry: ['regime'], visibleOnlyAfterResolution: [], trade: { ...trade, id: 'p5-b' }, username: 'contract-user' });
    ok('phase5: a repeat pattern extends one candidate with distinct trades', c1.id === c2.id && c2.tradeIds.length === 2);

    const rp = rl.proposeRuleChange({ patternKey: 'breakout-range', when: 'regime trending, HTF structure holds', action: 'tighten stops', direction: 'tighten', quadrant: 'good_call_bad_luck', knowableAtEntry: ['regime', 'HTF structure'], visibleOnlyAfterResolution: [], tradeIds: ['p5-a', 'p5-b'], reason: 'two trades' });
    ok('phase5: a gated rule is proposed, not applied', rp.ok === true && !!rl.pendingRuleProposal('breakout-range'));
    if (rp.ok) {
        const rule = rl.confirmRuleProposal(rp.proposal.id, 10, 'contract-user', 1000);
        ok('phase5: confirm starts the TTL from the live trade count', !!rule
            && rule.status === 'active' && rule.confirmedTradeCount === 10
            && rule.expiresAtMs === 1000 + rule.ttlDays * 86400000);
        ok('phase5: TTL expires by time and by new trades',
            rl.isRuleExpired(rule, 10, rule.expiresAtMs + 1).expired === true
            && rl.isRuleExpired(rule, 10 + rule.ttlTrades, 1000).expired === true);
        const pruned = rl.pruneExpiredRules('contract-user', 10, rule.expiresAtMs + 1);
        ok('phase5: expiry is transitioned AND persisted', pruned.some(r => r.id === rule.id && r.status === 'expired')
            && rl.readActiveRules('contract-user', 10, rule.expiresAtMs + 1).length === 0);
    }

    const measured = jt.buildTradeResolutionRecord({
        outcome: 'WIN', followedPlan: false,
        decidedAt: '2026-11-18T00:00:00.000Z', outcomeResolvedAt: '2026-11-18T00:30:00.000Z',
        maxAdverseExcursion: -1, maxFavorableExcursion: 3, marketRegime: 'trending',
        analysis: { strategy: 'breakout', confidence: 'High', rrRatio: 2, entryPoints: [{ price: '100' }], stopLoss: '99' },
    });
    ok('phase5: resolution records keep knowable facts beside excursions in R',
        measured.planAsLogged === false && Math.abs((measured.maeR ?? 0) + 1) < 1e-9
        && Math.abs((measured.mfeR ?? 0) - 3) < 1e-9 && measured.timeToResolutionMs === 1_800_000
        && measured.regimeAtEntry === 'trending');

    // It must read the stored result, not work it out again.
    const settled = {
        id: 'p5-settled', outcome: 'WIN', analysis: { strategy: 'breakout' },
        resolutionRecord: {
            planAsLogged: true, maePercent: -2, mfePercent: 4, maeR: -1, mfeR: 2,
            timeToResolutionMs: 900_000, timeToResolution: '15m',
            slHitThenReversedToTp: true, regimeAtEntry: 'trending', contextAtEntry: 'entry context',
        },
    };
    const reviewed = rl.reviewTrade(settled, 1, 'contract-user');
    ok('phase5: a stored SL-then-reverse settlement flows into the review, record authoritative',
        reviewed.resolutionRecord.slHitThenReversedToTp === true
        && reviewed.resolutionRecord.maeR === -1 && reviewed.resolutionRecord.mfeR === 2
        && reviewed.resolutionRecord.timeToResolution === '15m'
        && reviewed.resolutionRecord.regimeAtEntry === 'trending'
        && reviewed.resolutionRecord.contextAtEntry === 'entry context'
        && reviewed.resolutionRecord.planAsLogged === true
        && reviewed.audit.visibleOnlyAfterResolution.includes('sl hit then reversed to tp'),
        JSON.stringify(reviewed.resolutionRecord));

    const unmeasured = jt.buildTradeResolutionRecord({ outcome: 'WIN' });
    ok('phase5: an unmeasured reversal is absent, never a fabricated false',
        unmeasured.slHitThenReversedToTp === undefined && !('slHitThenReversedToTp' in unmeasured));

    const planInput = { focusPairs: ['BTCUSDT'], sessionBias: 'Long', invalidations: ['break'], maxTrades: 2, maxLossR: 1, reason: 'dated' };
    const dated = sp.proposeSessionPlan({ ...planInput, dateKey: '2026-11-23' });
    const defaulted = sp.checkSessionPlanProposal(planInput);
    const badDate = sp.checkSessionPlanProposal({ ...planInput, dateKey: '23-11-2026' });
    ok('phase5: dateKey round-trips; absent defaults to today, malformed is refused',
        dated.ok === true && dated.proposal.dateKey === '2026-11-23'
        && defaulted.ok === true && defaulted.proposal.dateKey === sp.currentSessionDateKey()
        && badDate.ok === false && /YYYY-MM-DD/.test(badDate.refused));

    // A dismissal is saved only as a decision. The memory is cleared here, as after a restart, and the decision
    // must still be there.
    const dPlan = sp.proposeSessionPlan({ ...planInput, dateKey: '2026-11-24' });
    ok('phase5: a scoped session-plan dismissal persists across a reload',
        dPlan.ok === true
        && sp.dismissSessionPlan(dPlan.proposal.id, 'scoped-user') === true
        && sp.readSessionPlanDecision(dPlan.proposal.id, 'scoped-user') === 'dismissed'
        && sp.readSessionPlanDecision(dPlan.proposal.id, 'other-user') === undefined
        && (() => {
            sp.__clearSessionPlansForTests();
            return sp.readSessionPlanDecision(dPlan.proposal.id, 'scoped-user') === 'dismissed';
        })());

    const dr = rl.proposeRuleChange({
        patternKey: 'dismiss-scope', when: 'regime trending', action: 'tighten', direction: 'tighten',
        quadrant: 'bad_call_bad_luck', knowableAtEntry: ['regime'], visibleOnlyAfterResolution: [],
        tradeIds: ['p5-a', 'p5-b'], reason: 'two trades',
    });
    ok('phase5: a scoped rule dismissal persists across a reload',
        dr.ok === true
        && rl.dismissRuleProposal(dr.proposal.id, 'scoped-user') === true
        && rl.readRuleDecision(dr.proposal.id, 'scoped-user') === 'dismissed'
        && rl.readRuleDecision(dr.proposal.id, 'other-user') === undefined
        && (() => {
            rl.clearRuleProposalsForTests();
            return rl.readRuleDecision(dr.proposal.id, 'scoped-user') === 'dismissed';
        })());

    const riskReceipt = '### TOOL RESULT: risk_state (ok)\n{"tool":"risk_state","values":{"open":{"count":1,"correlated":false},"drawdown":{"todayR":0,"weekR":-1,"light":"yellow"},"kelly":{"available":true,"halfKellyPct":1.5}}}\n<<<AUGUST-UNTRUSTED END';
    const riskCard = sc.statsCardFromReceipt('risk_state', riskReceipt);
    ok('phase5: risk_state receipt becomes a stats card', riskCard.ok === true && riskCard.snapshot.tool === 'risk_state');
};

module.exports = [checkSessionGuard, checkSessionPlan];
