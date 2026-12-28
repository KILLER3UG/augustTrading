'use strict';
/** Cards for what an agent proposes and only the trader decides. */

const { installBrowser, ok, installStorage, loadModule } = require('./kit.cjs');

// A correction to a finished trade is only a proposal. It must change something, and once decided it can't be opened
// again.
const checkCorrectionProposals = () => {
    const sc = loadModule('src/services/trade/settlementCorrection.ts');
    ok('settlement correction: a proposal needs a row, a reason and one changed field',
        sc.checkSettlementCorrection({ tradeId: 't1', reason: 'r' }).ok === false
        && sc.checkSettlementCorrection({ tradeId: 't1', outcome: 'WIN' }).ok === false
        && sc.checkSettlementCorrection({ reason: 'r', outcome: 'WIN' }).ok === false
        && sc.checkSettlementCorrection({ tradeId: 't1', reason: 'r', outcome: 'WIN' }).ok === true);
    ok('settlement correction: a stored proposal is pending, then resolved by a decision',
        (() => {
            sc.__clearSettlementCorrectionsForTests();
            const p = sc.proposeSettlementCorrection({ tradeId: 't2', reason: 'fill contradicts record', pnlAmount: -12.5 });
            if (!p.ok || sc.pendingSettlementCorrection('t2') === undefined) return false;
            if (!sc.dismissSettlementCorrection('t2')) return false;
            return sc.pendingSettlementCorrection('t2') === undefined
                && sc.settlementCorrectionStateOf('t2') === 'dismissed';
        })());
    ok('settlement correction: a CONFIRMED row is not re-opened by a second proposal',
        (() => {
            sc.__clearSettlementCorrectionsForTests();
            sc.proposeSettlementCorrection({ tradeId: 't3', reason: 'a', outcome: 'LOSS' });
            sc.confirmSettlementCorrection('t3');
            const again = sc.proposeSettlementCorrection({ tradeId: 't3', reason: 'b', outcome: 'WIN' });
            return again.ok === false && sc.pendingSettlementCorrection('t3') === undefined;
        })());
};

// Moving a strategy between draft, active and retired is a proposal, and only the trader's tap writes it. It must
// change something, name a strategy that exists, and stay closed once decided.
const checkStrategyActivation = () => {
    const sa = loadModule('src/services/trade/strategyActivation.ts');
    sa.__clearStrategyActivationsForTests();
    ok('strategy activation: a proposal needs a slug, a known action and a reason',
        sa.checkStrategyActivation({ slug: '', action: 'activate', reason: 'r', currentStatus: 'draft', slugExists: true }).ok === false
        && sa.checkStrategyActivation({ slug: 's', action: 'enable', reason: 'r', currentStatus: 'draft', slugExists: true }).ok === false
        && sa.checkStrategyActivation({ slug: 's', action: 'activate', reason: '', currentStatus: 'draft', slugExists: true }).ok === false
        && sa.checkStrategyActivation({ slug: 's', action: 'activate', reason: 'r', currentStatus: 'draft', slugExists: false }).ok === false);
    ok('strategy activation: a same-status proposal is refused, a real one carries before/after',
        sa.checkStrategyActivation({ slug: 's', action: 'activate', reason: 'r', currentStatus: 'active', slugExists: true }).ok === false
        && sa.checkStrategyActivation({ slug: 's', action: 'retire', reason: 'r', currentStatus: 'active', slugExists: true }).ok === true
        && sa.checkStrategyActivation({ slug: 's', action: 'retire', reason: 'r', currentStatus: 'active', slugExists: true }).proposal.proposedStatus === 'retired');
    ok('strategy activation: confirm resolves by slug and frees the slot',
        (() => {
            sa.__clearStrategyActivationsForTests();
            const checked = sa.checkStrategyActivation({ slug: 'plan-a', action: 'activate', reason: 'r', currentStatus: 'draft', slugExists: true });
            if (!checked.ok) return false;
            // Added by hand, because the tool itself reads the notebook, which is not loaded here.
            const pending = checked.proposal;
            sa.__seedPendingStrategyForTests(pending);
            if (sa.pendingStrategyActivation('plan-a') === undefined) return false;
            const confirmed = sa.confirmStrategyActivation('plan-a');
            return !!confirmed
                && sa.pendingStrategyActivation('plan-a') === undefined
                && sa.strategyActivationStateOf(pending.id) === 'confirmed';
        })());
    ok('strategy activation: the revert window opens, expires and clears',
        (() => {
            sa.__clearStrategyActivationsForTests();
            const t0 = 1_000_000_000_000;
            sa.markStrategyRevertWindow('p1', 'draft', t0);
            const open = sa.strategyRevertOf('p1', t0 + 1000);
            const gone = sa.strategyRevertOf('p1', t0 + sa.STRATEGY_REVERT_WINDOW_MS + 1);
            sa.markStrategyRevertWindow('p2', 'active', t0);
            sa.clearStrategyRevertWindow('p2');
            return !!open && open.previousStatus === 'draft' && gone === undefined && sa.strategyRevertOf('p2', t0) === undefined;
        })());
    ok('strategy activation: a confirm with a stale card id refuses (F3)',
        (() => {
            sa.__clearStrategyActivationsForTests();
            const first = sa.checkStrategyActivation({ slug: 'plan-x', action: 'activate', reason: 'a', currentStatus: 'draft', slugExists: true });
            sa.__seedPendingStrategyForTests(first.ok ? first.proposal : { id: 'x', slug: 'plan-x', name: 'x', action: 'activate', reason: 'a', currentStatus: 'draft', proposedStatus: 'active', createdAt: '' });
            const second = sa.checkStrategyActivation({ slug: 'plan-x', action: 'retire', reason: 'b supersedes', currentStatus: 'draft', slugExists: true });
            if (!second.ok) return false;
            sa.__seedPendingStrategyForTests(second.proposal);
            return sa.confirmStrategyActivation('plan-x', first.ok ? first.proposal.id : 'x') === undefined
                && sa.pendingStrategyActivation('plan-x') !== undefined
                && sa.confirmStrategyActivation('plan-x', second.proposal.id)?.id === second.proposal.id;
        })());
    ok('strategy activation: a failed write restores the pending proposal (F4)',
        (() => {
            sa.__clearStrategyActivationsForTests();
            const checked = sa.checkStrategyActivation({ slug: 'plan-y', action: 'activate', reason: 'r', currentStatus: 'draft', slugExists: true });
            if (!checked.ok) return false;
            sa.__seedPendingStrategyForTests(checked.proposal);
            const confirmed = sa.confirmStrategyActivation('plan-y', checked.proposal.id);
            if (!confirmed || sa.pendingStrategyActivation('plan-y') !== undefined) return false;
            sa.restorePendingStrategyActivation(confirmed);
            return sa.pendingStrategyActivation('plan-y')?.id === confirmed.id
                && sa.strategyActivationStateOf(confirmed.id) === undefined;
        })());
    ok('strategy activation: streak pause 0 disables the arm',
        (() => {
            const sg2 = loadModule('src/services/validation/SessionGuardService.ts');
            const now = new Date();
            const halfDayMs2 = (now.getTime() - sg2.utcDayStart(now).getTime()) / 2;
            const isoAt = (msAgo) => new Date(now.getTime() - msAgo).toISOString();
            const rows = [{ id: 'a', outcome: 'LOSS', timestamp: isoAt(halfDayMs2), analysis: { createdAt: isoAt(halfDayMs2) } },
                          { id: 'b', outcome: 'LOSS', timestamp: isoAt(halfDayMs2), analysis: { createdAt: isoAt(halfDayMs2) } }];
            const on = sg2.assessSession(rows, 10000, { ...sg2.DEFAULT_SESSION_GUARD, postLossCooldownMin: 0, lossStreakPause: 2, maxTradesPerDay: 5 });
            const off = sg2.assessSession(rows, 10000, { ...sg2.DEFAULT_SESSION_GUARD, postLossCooldownMin: 0, lossStreakPause: 0, maxTradesPerDay: 5 });
            return on.streakPauseActive === true && off.streakPauseActive === false && off.level !== 'standdown';
        })());
};

// The statistics card shows the tool's own numbers. Other tools, or an answer in prose, give no card.
const checkStatsCard = () => {
    const sc = loadModule('src/services/trade/statsCard.ts');
    ok('stats card: the three stats tools parse into snapshots, other tools refuse',
        sc.statsCardFromReceipt('get_setup_history_stats', JSON.stringify({ sample: 3, wins: 2, losses: 1, winRate: 66.7, wilson95: { low: 0.2, high: 0.9 } })).ok === true
        && sc.statsCardFromReceipt('playbook_attribution', JSON.stringify({ detectors: [] })).ok === true
        && sc.statsCardFromReceipt('get_trade_log', JSON.stringify({ returned: 2, records: [] })).ok === true
        && sc.statsCardFromReceipt('get_price_snapshot', JSON.stringify({ price: 1 })).ok === false
        && sc.statsCardFromReceipt('not_a_tool', '{}').ok === false);
    ok('stats card: the snapshot carries the receipt fields verbatim (win rate, CI, sample)',
        (() => {
            const r = sc.statsCardFromReceipt('get_setup_history_stats', JSON.stringify({ sample: 3, wins: 2, losses: 1, winRate: 66.7, wilson95: { low: 0.2, high: 0.9 } }));
            return r.ok && r.snapshot.payload.winRate === 66.7 && r.snapshot.payload.wilson95.low === 0.2 && r.snapshot.payload.sample === 3;
        })());
    ok('stats card: a prose receipt (non-JSON) attaches nothing',
        sc.statsCardFromReceipt('get_setup_history_stats', 'plain prose answer').ok === false);
};

// A card that was saved with a chat is linked to its proposal again. All stores must come from one bundle, or each has
// its own memory.
const checkSavedCards = () => {
    const hy = loadModule('src/services/trade/cardHydration.ts', {
        risk: 'src/services/trade/riskChangeProposal.ts',
        strat: 'src/services/trade/strategyActivation.ts',
        sett: 'src/services/trade/settlementCorrection.ts',
        ta: 'src/services/trade/tradeActionProposal.ts',
        hs: 'src/utils/harnessSettings.ts',
    });
    hy.risk.__clearRiskChangesForTests();
    hy.strat.__clearStrategyActivationsForTests();
    installStorage();
    localStorage.setItem('harness_settings_v1', JSON.stringify({ riskPercent: 0.5 }));
    const msg = (id, over) => ({ id, role: 'AI', text: 'x', createdAt: '2026-11-17T00:00:00.000Z', ...over });
    const messages = [
        msg('m1', { riskChange: { id: 'rc-landed', target: 'riskPercent', reason: 'r', currentValue: 1, proposedValue: 0.5, direction: 'tighten', createdAt: '2026-11-17T00:00:00.000Z' } }),
        msg('m2', { riskChange: { id: 'rc-pending', target: 'minEdgeR', reason: 'r', currentValue: 0, proposedValue: 1, direction: 'tighten', createdAt: '2026-11-17T00:00:00.000Z' } }),
    ];
    hy.hydrateCardsFromMessages(messages, []);
    const c1 = hy.risk.riskChangeStateOf('rc-landed') === 'confirmed';
    const c2 = hy.risk.riskChangeStateOf('rc-pending') === undefined;
    const c3 = hy.risk.pendingRiskChange('minEdgeR') !== undefined;
    const c4 = hy.risk.pendingRiskChange('riskPercent') === undefined;
    ok('hydration: a risk proposal the settings already match seeds CONFIRMED; the other seeds PENDING',
        c1 && c2 && c3 && c4,
        `c1=${c1} c2=${c2} c3=${c3} c4=${c4} settingsRisk=${hy.hs.getHarnessSettings().riskPercent}`);
};

// Moving the levels of a plan, or closing it, is a proposal. It must change something, have real numbers, and stay
// closed once decided.
const checkTradeActionProposals = () => {
    const ta = loadModule('src/services/trade/tradeActionProposal.ts');
    ok('trade action: update needs a plan, a reason and one changed level',
        ta.checkTradeActionProposal({ kind: 'update', planId: 'p1', reason: 'r' }).ok === false
        && ta.checkTradeActionProposal({ kind: 'update', planId: 'p1', entry: 1 }).ok === false
        && ta.checkTradeActionProposal({ kind: 'update', reason: 'r', entry: 1 }).ok === false
        && ta.checkTradeActionProposal({ kind: 'update', planId: 'p1', reason: 'r', stopLoss: 2 }).ok === true);
    ok('trade action: a non-numeric level or a 6th target is refused',
        ta.checkTradeActionProposal({ kind: 'update', planId: 'p', reason: 'r', entry: 'x' }).ok === false
        && ta.checkTradeActionProposal({ kind: 'update', planId: 'p', reason: 'r', takeProfits: [1, 2, 3, 4, 5, 6] }).ok === false);
    ok('trade action: close needs only a plan and a reason',
        ta.checkTradeActionProposal({ kind: 'close', planId: 'p2', reason: 'thesis broken' }).ok === true);
    ok('trade action: a proposal is pending, then resolved by a decision',
        (() => {
            ta.__clearTradeActionProposalsForTests();
            const p = ta.proposeTradeAction({ kind: 'close', planId: 'p3', reason: 'r' });
            if (!p.ok || ta.pendingTradeAction('p3') === undefined) return false;
            if (!ta.dismissTradeAction('p3')) return false;
            return ta.pendingTradeAction('p3') === undefined && ta.tradeActionStateOf('p3') === 'dismissed';
        })());
    ok('trade action: a CONFIRMED plan is not re-opened by a second proposal',
        (() => {
            ta.__clearTradeActionProposalsForTests();
            ta.proposeTradeAction({ kind: 'update', planId: 'p4', reason: 'a', stopLoss: 1 });
            ta.confirmTradeAction('p4');
            const again = ta.proposeTradeAction({ kind: 'update', planId: 'p4', reason: 'b', stopLoss: 2 });
            return again.ok === false && ta.pendingTradeAction('p4') === undefined;
        })());
};

// The card for a trade. Approving twice does nothing new, an old plan says so, a refusal is recorded, and one approval
// can be undone for a short time.
const checkDecisionCard = () => {
    installBrowser();
    const td = loadModule('src/services/trade/tradeDecision.ts');

    // At its entry a new plan is up to date.
    const fresh = td.assessProposalStaleness({ entry: 100, stopLoss: 98, mark: 100.2, presentedAt: Date.now() - 60_000 });
    ok('decision card: a fresh plan at its entry is not stale',
        fresh.stale === false && fresh.expired === false && fresh.reasons.length === 0, JSON.stringify(fresh));

    // Out of date once price moved half the distance to the stop.
    const drifted = td.assessProposalStaleness({ entry: 100, stopLoss: 98, mark: 101.2, presentedAt: Date.now() - 60_000 });
    ok('decision card: drift past half the stop distance is stale and names the drift',
        drifted.stale === true && drifted.driftPct !== null && Math.abs(drifted.driftPct - 1.2) < 1e-9
        && /101\.2/.test(drifted.reasons.join(' ')) && /stop distance/.test(drifted.reasons.join(' ')), JSON.stringify(drifted));

    // The same for a short.
    const driftedDown = td.assessProposalStaleness({ entry: 100, stopLoss: 102, mark: 98.9, presentedAt: Date.now() - 60_000 });
    ok('decision card: drift below the entry is stale by the same rule',
        driftedDown.stale === true && driftedDown.drift !== null && driftedDown.drift < 0, JSON.stringify(driftedDown));

    // It also gets out of date with time.
    const old = td.assessProposalStaleness({ entry: 100, stopLoss: 98, mark: 100, presentedAt: Date.now() - (td.PROPOSAL_VALIDITY_MS + 60_000) });
    ok('decision card: a plan past its validity window is expired even at its entry',
        old.stale === true && old.expired === true && /validity window/.test(old.reasons.join(' ')), JSON.stringify(old));

    // Without a price or a time it does not claim a move.
    const blind = td.assessProposalStaleness({ entry: 100, stopLoss: 98, mark: null, presentedAt: null });
    ok('decision card: no mark and no timestamp is not claimed as staleness',
        blind.stale === false && blind.drift === null && blind.driftPct === null, JSON.stringify(blind));

    // One receipt for each decision.
    td.__clearApprovalReceiptsForTests();
    td.markApprovalReceipt('plan-a');
    td.markApprovalReceipt('plan-a');
    ok('decision card: a replayed approval does not mint a second receipt',
        td.hasApprovalReceipt('plan-a') === true);
    td.clearApprovalReceipt('plan-a');
    ok('decision card: an undo frees the receipt slot for a fresh decision',
        td.hasApprovalReceipt('plan-a') === false);

    // The receipt is a record for the model. It names the trade, and any new action needs a new card.
    const receipt = td.formatApprovalReceiptForModel({
        planId: 'plan-b', symbol: 'BTCUSDT', direction: 'Long',
        entry: 100, stopLoss: 98, takeProfits: [104, 108], rowId: 'row-1', watchArmed: true,
    });
    ok('decision card: the approval receipt speaks as the harness and names the row',
        receipt.includes('APPROVAL RECEIPT') && receipt.includes('row-1') && receipt.includes('plan-b')
        && receipt.includes('BTCUSDT'), receipt.slice(0, 160));
    ok('decision card: the receipt fences authority — no level moves, closes or risk changes without a fresh card',
        /do not move levels, close the trade or change risk/.test(receipt)
        && /fresh proposal card/.test(receipt), receipt.slice(-220));
    ok('decision card: the receipt is a harness turn, never trader prose',
        receipt.startsWith('HARNESS NOTE'));

    // After an undo it says so.
    const undone = td.formatApprovalUndoneForModel({ planId: 'plan-b', rowId: 'row-1' });
    ok('decision card: the undo receipt says the row is deleted and nothing is tracked',
        /APPROVAL UNDONE/.test(undone) && /deleted/.test(undone) && /nothing is tracked/.test(undone), undone.slice(0, 160));

    // A refusal is recorded as HOLD.
    const declined = td.recordTraderDecline({ symbol: 'ethusdt', direction: 'Short', entry: 50, stopLoss: 52, takeProfits: [46], planId: 'plan-c' }, 'R:R too thin');
    ok('decision card: a reject records a decline with the reason and desk source',
        declined !== null && declined.symbol === 'ETHUSDT' && declined.source === 'desk'
        && /R:R too thin/.test(declined.reason) && declined.direction === 'Short', JSON.stringify(declined));
    const declinedBare = td.recordTraderDecline({ symbol: 'BTCUSDT', direction: 'Long', entry: 1, stopLoss: 0.9, takeProfits: [1.2] }, '   ');
    ok('decision card: a reject without a reason is still recorded as a decline',
        declinedBare !== null && /without a stated reason/.test(declinedBare.reason), JSON.stringify(declinedBare));

    // It opens with the approval and ends on its own.
    td.__clearUndoWindowsForTests();
    const t0 = 1_000_000_000;
    td.markUndoWindow('entry-1', 'row-9', 'plan-d', t0);
    const mid = td.undoWindowOf('entry-1', t0 + 1_000);
    ok('decision card: the undo window opens with the row and plan it reverses',
        mid !== undefined && mid.rowId === 'row-9' && mid.planId === 'plan-d' && mid.msLeft > 0, JSON.stringify(mid));
    ok('decision card: the undo window closes itself after UNDO_WINDOW_MS',
        td.undoWindowOf('entry-1', t0 + td.UNDO_WINDOW_MS + 1) === undefined);
    td.markUndoWindow('entry-2', 'row-10', undefined, t0);
    td.clearUndoWindow('entry-2');
    ok('decision card: clearing the window forgets the entry',
        td.undoWindowOf('entry-2', t0) === undefined);
};

// The card for a limit. Only the trader's tap writes it: one tap for a tighter limit, two for a looser one.
const checkRiskChangeCard = () => {
    installBrowser();
    const rc = loadModule('src/services/trade/riskChangeProposal.ts');

    ok('risk card: lower risk %, leverage, daily-loss and trade caps are TIGHTEN',
        rc.classifyRiskChange('riskPercent', 1, 0.5) === 'tighten'
        && rc.classifyRiskChange('defaultLeverage', 10, 5) === 'tighten'
        && rc.classifyRiskChange('guardDailyLossPct', 2, 1) === 'tighten'
        && rc.classifyRiskChange('guardMaxTradesPerDay', 3, 2) === 'tighten');
    ok('risk card: a HIGHER edge floor is TIGHTEN (it refuses more plans)',
        rc.classifyRiskChange('minEdgeR', 0, 0.5) === 'tighten'
        && rc.classifyRiskChange('minEdgeR', 0, -0.5) === 'loosen');
    ok('risk card: the guard preset tightens toward default and loosens toward ftmo',
        rc.classifyRiskChange('guardPreset', 'ftmo', 'default') === 'tighten'
        && rc.classifyRiskChange('guardPreset', 'default', 'ftmo') === 'loosen');
    ok('risk card: a proposal that changes nothing is refused',
        rc.classifyRiskChange('riskPercent', 1, 1) === 'same');

    // The same limits as in Settings. "Before" on the card is the current setting.
    rc.__clearRiskChangesForTests();
    localStorage.setItem('harness_settings_v1', JSON.stringify({ riskPercent: 1, defaultLeverage: 10, minEdgeR: 0 }));
    ok('risk card: out-of-bounds, malformed and no-op values are refused',
        rc.proposeRiskChange({ target: 'riskPercent', value: 50, reason: 'r' }).ok === false
        && rc.proposeRiskChange({ target: 'guardMaxTradesPerDay', value: 2.5, reason: 'r' }).ok === false
        && rc.proposeRiskChange({ target: 'guardPreset', value: 'loose', reason: 'r' }).ok === false
        && rc.proposeRiskChange({ target: 'riskPercent', value: 1, reason: 'r' }).ok === false);
    ok('risk card: a proposal without a reason is refused',
        rc.proposeRiskChange({ target: 'riskPercent', value: 0.5, reason: '  ' }).ok === false);

    const proposed = rc.proposeRiskChange({ target: 'riskPercent', value: 0.5, reason: 'tighten for the range' });
    ok('risk card: a proposal is recorded with the live current value and direction',
        proposed.ok === true && proposed.proposal.currentValue === 1
        && proposed.proposal.direction === 'tighten'
        && rc.pendingRiskChange('riskPercent') !== undefined,
        JSON.stringify(proposed.ok ? proposed.proposal : proposed));
    const confirmed = rc.confirmRiskChange('riskPercent');
    ok('risk card: the confirm resolves the proposal and clears it',
        !!confirmed && confirmed.proposedValue === 0.5 && rc.pendingRiskChange('riskPercent') === undefined
        && rc.riskChangeStateOf(confirmed.id) === 'confirmed');
    const again = rc.proposeRiskChange({ target: 'riskPercent', value: 2, reason: 'eased back' });
    ok('risk card: a new proposal supersedes a decided one (risk tuning is ongoing)',
        again.ok === true && again.proposal.direction === 'loosen'
        && rc.pendingRiskChange('riskPercent').proposedValue === 2
        // A new proposal must not show the result of the last one.
        && rc.riskChangeStateOf(again.proposal.id) === undefined
        && rc.riskRevertOf(again.proposal.id) === undefined);
    ok('risk card: the dismiss resolves without touching anything',
        rc.dismissRiskChange('riskPercent') === true
        && rc.riskChangeStateOf(again.proposal.id) === 'dismissed'
        && rc.pendingRiskChange('riskPercent') === undefined);

    rc.markRiskRevertWindow(again.proposal.id, 1, 1_000_000);
    const rev = rc.riskRevertOf(again.proposal.id, 1_000_000 + 1_000);
    ok('risk card: the revert window carries the replaced value',
        rev !== undefined && rev.previousValue === 1 && rev.msLeft > 0);
    ok('risk card: the revert window expires on its own',
        rc.riskRevertOf(again.proposal.id, 1_000_000 + rc.RISK_REVERT_WINDOW_MS + 1) === undefined);
    rc.markRiskRevertWindow(again.proposal.id, 1, 1_000_000);
    rc.clearRiskRevertWindow(again.proposal.id);
    ok('risk card: clearing the revert window forgets it',
        rc.riskRevertOf(again.proposal.id, 1_000_000) === undefined);
    ok('risk change: a confirm with a stale card id refuses (F3 - the newer proposal must not be resolved by the older card)',
        (() => {
            rc.__clearRiskChangesForTests();
            const first = rc.proposeRiskChange({ target: 'riskPercent', value: 0.5, reason: 'a' });
            const second = rc.proposeRiskChange({ target: 'riskPercent', value: 0.4, reason: 'b supersedes' });
            if (!first.ok || !second.ok) return false;
            // The first card is no longer the one that waits.
            return rc.confirmRiskChange('riskPercent', first.proposal.id) === undefined
                && rc.pendingRiskChange('riskPercent') !== undefined
                && rc.confirmRiskChange('riskPercent', second.proposal.id)?.id === second.proposal.id
                && rc.dismissRiskChange('riskPercent', 'not-an-id') === false;
        })());
    ok('risk change: the streak pause and the cooldown are targets, on their own axes',
        rc.RISK_TARGETS.includes('guardStreakPause') && rc.RISK_TARGETS.includes('guardPostLossCooldownMin')
        && rc.classifyRiskChange('guardStreakPause', 2, 3) === 'loosen'
        && rc.classifyRiskChange('guardStreakPause', 2, 1) === 'tighten'
        && rc.classifyRiskChange('guardPostLossCooldownMin', 240, 60) === 'loosen'
        && rc.classifyRiskChange('guardPostLossCooldownMin', 240, 480) === 'tighten');
};

module.exports = [
    checkCorrectionProposals,
    checkStrategyActivation,
    checkStatsCard,
    checkSavedCards,
    checkTradeActionProposals,
    checkDecisionCard,
    checkRiskChangeCard,
];
