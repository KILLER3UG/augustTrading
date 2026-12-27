import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import { getActiveUsername } from '../../../../utils/activeUser';
import { proposeSessionPlan } from '../../../trade/sessionPlan';
import { readActiveRules } from '../../../learning/tradeRules/activeRules';
import type { ReviewQuadrant } from '../../../learning/tradeRules/quadrant';
import { reviewTrade } from '../../../learning/tradeRules/reviewTrade';
import { proposeRuleChange } from '../../../learning/tradeRules/ruleProposals';

/**
 * journalHandlers — the journal write and proposal tools: correct_trade_outcome, update_trade, close_trade, run_review, the propose_* tools and refresh_journal_review.
 *
 * Moved out of `executor` › `executeDeskTool`'s switch verbatim. `runJournalTool` runs
 * its own switch over the same cases: a case that returned a finished
 * `DeskToolResult` still does; a case that set `content` and broke out now
 * returns it as a `DeskToolBody`, and the executor applies the budget, the
 * freshness stamps and the cache to it exactly as before.
 */
export async function runJournalTool(call: DeskToolCall, context: DeskToolContext, _fallback: string): Promise<DeskToolResult | DeskToolBody> {
    let content: string;

    switch (call.name) {
            case 'correct_trade_outcome': {
                // A PROPOSED settlement fix (audit P-6). It records a proposal the
                // transcript renders as a card; the row is untouched until the
                // trader confirms, and the confirm goes through the SAME journal
                // hook a human edit calls. The gate here is the proposal's own
                // validation — never a silent write.
                const raw = {
                    tradeId: asString(call.arguments.tradeId),
                    outcome: call.arguments.outcome,
                    pnlAmount: call.arguments.pnlAmount,
                    pnlPercent: call.arguments.pnlPercent,
                    correctedEntry: call.arguments.correctedEntry,
                    reason: asString(call.arguments.reason),
                };
                if (raw.outcome !== undefined && raw.outcome !== 'WIN' && raw.outcome !== 'LOSS') {
                    return rejectedResult(call, 'correct_trade_outcome rejected: outcome must be WIN or LOSS.');
                }
                const { checkSettlementCorrection, proposeSettlementCorrection } = await import('../../../trade/settlementCorrection');
                const checked = checkSettlementCorrection(raw);
                if (!checked.ok) {
                    return rejectedResult(call, `correct_trade_outcome rejected: ${checked.refused}.`);
                }
                // The row must EXIST: a proposal for an id that is not in the
                // journal (already deleted, or a hallucinated id) would render
                // a ghost card whose confirm is a silent no-op write.
                const rowExists = (context.trades ?? []).some(t => t.id === checked.proposal.tradeId);
                if (!rowExists) {
                    return rejectedResult(call, `correct_trade_outcome rejected: no journal row "${checked.proposal.tradeId}" exists to correct.`);
                }
                const stored = proposeSettlementCorrection(checked.proposal);
                if (!stored.ok) {
                    return rejectedResult(call, `correct_trade_outcome rejected: ${stored.refused}.`);
                }
                const changed = [
                    checked.proposal.outcome !== undefined ? `outcome -> ${checked.proposal.outcome}` : null,
                    checked.proposal.pnlAmount !== undefined ? `pnlAmount -> ${checked.proposal.pnlAmount}` : null,
                    checked.proposal.pnlPercent !== undefined ? `pnlPercent -> ${checked.proposal.pnlPercent}` : null,
                ].filter(Boolean).join(', ');
                content = [
                    `CORRECTION PROPOSED for row ${checked.proposal.tradeId}: ${changed}.`,
                    'The trader sees a confirmation card; NOTHING changes until they confirm it. When they do, the row is written through the journal\'s own correction path (correctedFrom, correctedAt, resolutionSource "correction").',
                    'No order was placed and no journal row was written by this call.',
                ].join(' ');
                break;
            }
            case 'update_trade':
            case 'close_trade': {
                // AUTHORITY CHANGES over an armed plan (principle 5). They RECORD
                // a proposal; the trader's confirm applies it through the
                // journal's own writers. Neither writes anything here, and
                // neither is reachable without the trader seeing a card.
                const { checkTradeActionProposal, proposeTradeAction } = await import('../../../trade/tradeActionProposal');
                const kind = call.name === 'close_trade' ? 'close' : 'update';
                const checked = checkTradeActionProposal({
                    kind,
                    planId: asString(call.arguments.planId),
                    reason: asString(call.arguments.reason),
                    entry: call.arguments.entry,
                    stopLoss: call.arguments.stopLoss,
                    takeProfits: call.arguments.takeProfits,
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                const stored = proposeTradeAction(checked.proposal);
                if (!stored.ok) return rejectedResult(call, `${call.name} rejected: ${stored.refused}.`);
                const p = checked.proposal;
                const changed = kind === 'close'
                    ? 'close the plan'
                    : [
                        p.entry !== undefined ? `entry -> ${p.entry}` : null,
                        p.stopLoss !== undefined ? `stopLoss -> ${p.stopLoss}` : null,
                        p.takeProfits !== undefined ? `targets -> ${p.takeProfits.join('/')}` : null,
                    ].filter(Boolean).join(', ');
                content = [
                    `${kind === 'close' ? 'CLOSE' : 'LEVEL CHANGE'} PROPOSED for plan ${p.planId}: ${changed}.`,
                    'The trader sees a confirmation card; NOTHING changes until they confirm it. The armed watch and the journal are untouched by this call.',
                    'No order was placed and no journal row was written.',
                ].join(' ');
                break;
            }
            case 'run_review': {
                // READ-ONLY on the notebook, risk settings and journal rows: the
                // review is computed from this turn's rows and returned as
                // findings. It DOES record ONE candidate lesson per trade review
                // (one trade is never a rule) and prunes expired learned rules;
                // it never writes a journal row, a risk setting or a notebook
                // page, and it arms nothing.
                const scope = (asString(call.arguments.scope) || 'weekly').toLowerCase();
                const rows = context.trades ?? [];
                // Pure JSON, no text prefix: the generic clipper is
                // JSON-aware, and a `POST-MORTEM DATA:` prefix used to bypass
                // it — a blind .slice could break the object mid-way. The
                // trade scope returns the same compact record shape
                // get_trade_log's `records` builds (the raw analysis blob
                // never ships), with the notes cut where they say so.
                if (scope === 'trade') {
                    const tradeId = asString(call.arguments.tradeId);
                    const row = rows.find(t => t.id === tradeId);
                    if (!row) return rejectedResult(call, `run_review rejected: no journal row "${tradeId}" among this turn's ${rows.length} rows. Call get_trade_log for the ids.`);
                    const review = reviewTrade(row, rows.length, getActiveUsername());
                    // A rule is never promoted by a review. N=1 stays a CANDIDATE;
                    // this receipt says so in the model's own language.
                    const activeRules = readActiveRules(getActiveUsername(), rows.length);
                    content = JSON.stringify({
                        tool: 'run_review', scope: 'trade', tradeId,
                        record: {
                            id: row.id,
                            planId: row.planId ?? null,
                            loggedAt: row.timestamp ?? null,
                            symbol: row.analysis?.coinName ?? null,
                            direction: row.analysis?.direction ?? null,
                            outcome: row.outcome,
                            entry: row.analysis?.entryPoints?.[0]?.price ?? null,
                            stopLoss: row.analysis?.stopLoss ?? null,
                            takeProfits: (row.analysis?.takeProfit ?? []).map(tp => tp.price),
                            leverage: row.leverage ?? null,
                            pnlAmount: row.pnlAmount ?? null,
                            pnlPercent: row.pnlPercent ?? null,
                            realizedR: row.realizedR ?? null,
                            netR: row.netR ?? null,
                            maxAdverseExcursion: row.maxAdverseExcursion ?? null,
                            maxFavorableExcursion: row.maxFavorableExcursion ?? null,
                            strategy: row.analysis?.strategy ?? null,
                            confidence: row.analysis?.confidence ?? null,
                            tags: [...(row.mistakeTags ?? []), ...(row.rootCauseClass ? [row.rootCauseClass] : [])],
                            notes: typeof row.postMortem === 'string' && row.postMortem.length > 600
                                ? `${row.postMortem.slice(0, 600)}… (${row.postMortem.length - 600} more chars — get_trade_log with records:true carries the same cut)`
                                : (row.postMortem ?? null),
                            resolutionRecord: row.resolutionRecord ?? review.resolutionRecord,
                        },
                        quadrant: review.quadrant,
                        knowableAtEntry: review.audit.knowableAtEntry,
                        visibleOnlyAfterResolution: review.audit.visibleOnlyAfterResolution,
                        candidateLesson: review.candidateLesson,
                        eligibleForRulePromotion: review.eligibleForRulePromotion,
                        promotionNote: review.eligibleForRulePromotion
                            ? 'This pattern now has >= 2 distinct trades and entry-only facts; a rule may be proposed with propose_rule_change.'
                            : 'single trade recorded as candidate lesson only; rule promotion requires >= 2 distinct trades',
                        activeRules: activeRules.map(r => ({
                            id: r.id, title: r.title, when: r.when, action: r.action,
                            direction: r.direction, ttlDays: r.ttlDays, ttlTrades: r.ttlTrades,
                        })),
                    }, null, 1);
                    break;
                }
                if (scope === 'monthly') {
                    const { buildMonthReport } = await import('../../../learning/periodReviews/monthlyReport');
                    content = JSON.stringify({ tool: 'run_review', scope: 'monthly', report: buildMonthReport(rows, Date.now()) }, null, 1);
                    break;
                }
                const { buildWeekStats } = await import('../../../learning/periodReviews/weekStats');
                content = JSON.stringify({ tool: 'run_review', scope: 'weekly', report: buildWeekStats(rows, Date.now()) }, null, 1);
                break;
            }
            case 'propose_risk_change': {
                // AUTHORITY OVER RISK is the trader's — the self-modification
                // rails deny the agent every risk path by name. The agent may
                // still PROPOSE: this records a card and changes nothing. The
                // confirm writes through the ONE settings writer the trader's
                // own Settings screen uses; the card's asymmetry (one tap to
                // tighten, an explicit re-confirm to loosen) lives there.
                const { proposeRiskChange } = await import('../../../trade/riskChangeProposal');
                const { isExchangeLimitTarget, loadExchangeLimits } = await import('../../../exchange/exchangeLimits');
                // A real-order cap is read fresh, so the card's "before" is the vault's.
                if (isExchangeLimitTarget(call.arguments.target)) await loadExchangeLimits();
                const checked = proposeRiskChange({
                    target: call.arguments.target,
                    value: call.arguments.value,
                    reason: asString(call.arguments.reason),
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                const p = checked.proposal;
                content = [
                    `RISK CHANGE PROPOSED: ${p.target} ${String(p.currentValue)} -> ${String(p.proposedValue)} (${p.direction}).`,
                    'The trader sees a confirmation card; NOTHING changes until they confirm it. Tightening confirms in one tap; loosening asks them to confirm it again.',
                    'No setting was written by this call.',
                ].join(' ');
                break;
            }
            case 'propose_ai_setting_change': {
                // AUTHORITY OVER THE AI'S OWN CAPABILITIES is the trader's —
                // Commit 4.7 took these switches out of Settings. The agent may
                // still PROPOSE: this records a card and changes NOTHING. The
                // confirm writes through the same settings path the trader's
                // own Settings screen uses; the card's asymmetry (one tap to
                // turn OFF, an explicit re-confirm to turn ON) lives there.
                const { proposeAiSettingChange, currentHybridIntelligenceEnabled } = await import('../../../trade/aiSettingProposal');
                const target = call.arguments?.target;
                const checked = proposeAiSettingChange({
                    target,
                    value: call.arguments?.value,
                    reason: asString(call.arguments?.reason),
                    currentValue: target === 'hybridIntelligence' ? (context.hybridIntelligenceEnabled ?? await currentHybridIntelligenceEnabled()) : undefined,
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                const ap = checked.proposal;
                content = [
                    `AI SETTING PROPOSED: ${ap.target} ${ap.currentValue ? 'ON' : 'OFF'} -> ${ap.proposedValue ? 'ON' : 'OFF'} (${ap.direction}).`,
                    'The trader sees a confirmation card; NOTHING changes until they confirm it. Turning a capability OFF confirms in one tap; turning it ON asks them to confirm it again.',
                    'No setting was written by this call — neither deskToolsEnabled nor hybridIntelligence was touched.',
                ].join(' ');
                break;
            }
            case 'propose_strategy_activation': {
                // AUTHORITY OVER THE SEAT'S PLAYING RULES is the trader's — a
                // plan moving into or out of the active context changes what
                // every seat is told each turn. The agent may still PROPOSE:
                // this records a card and changes nothing. The confirm writes
                // through the ONE writer the trader's own Settings screen uses
                // (setStrategyStatus); the card shows the before/after status.
                const { proposeStrategyActivation } = await import('../../../trade/strategyActivation');
                const checked = proposeStrategyActivation({
                    slug: call.arguments.slug,
                    action: call.arguments.action,
                    reason: asString(call.arguments.reason),
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                const sp = checked.proposal;
                content = [
                    `STRATEGY ${sp.action.toUpperCase()} PROPOSED: "${sp.name}" (${sp.slug}) ${sp.currentStatus} -> ${sp.proposedStatus}.`,
                    'The trader sees a confirmation card; NOTHING changes until they confirm it.',
                    'No plan status was written by this call.',
                ].join(' ');
                break;
            }
            case 'propose_session_plan': {
                // The desk may SEE that a session needs bounds and SAY so; it
                // may never activate a plan by itself. The card's confirm is
                // the only writer, through the sessionPlan persist path.
                const checked = proposeSessionPlan({
                    focusPairs: call.arguments?.focusPairs,
                    sessionBias: call.arguments?.sessionBias,
                    invalidations: call.arguments?.invalidations,
                    maxTrades: call.arguments?.maxTrades,
                    maxLossR: call.arguments?.maxLossR,
                    notes: call.arguments?.notes,
                    dateKey: asString(call.arguments?.dateKey) || undefined,
                    reason: asString(call.arguments?.reason),
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
                const p = checked.proposal;
                content = [
                    `SESSION PLAN PROPOSED (id ${p.id}) for ${p.dateKey}: focus ${p.focusPairs.join(', ')};`,
                    ` bias ${p.sessionBias}; max ${p.maxTrades} trades; max loss ${p.maxLossR}R; invalidations ${p.invalidations.join(', ')}.`,
                    'The trader sees a confirmation card; NOTHING is active until they confirm it. No plan was activated by this call.',
                ].join('');
                break;
            }
            case 'propose_rule_change': {
                // Promotion is gated TWICE: N >= 2 distinct trades, and only
                // facts knowable at entry. Both refusals come from the one
                // pure checker so the tool, the card and the contract agree.
                // The N >= 2 gate counts EVIDENCE, not model words: an id that
                // is not in this turn's journal cannot support a rule. This is
                // the same existence gate run_review already applies.
                const suppliedIds = Array.isArray(call.arguments?.tradeIds)
                    ? call.arguments.tradeIds.map((v: unknown) => String(v)) : [];
                const knownIds = new Set((context.trades ?? []).map(t => t.id));
                const unknownId = suppliedIds.find(id => !knownIds.has(id));
                if (unknownId) {
                    return rejectedResult(call, `${call.name} rejected: trade id "${unknownId}" is not among this turn's ${knownIds.size} journal rows. Call get_trade_log for the real ids.`);
                }
                const checked = proposeRuleChange({
                    patternKey: asString(call.arguments?.patternKey),
                    title: asString(call.arguments?.title) || undefined,
                    when: asString(call.arguments?.when),
                    action: asString(call.arguments?.action),
                    direction: call.arguments?.direction === 'loosen' ? 'loosen' : 'tighten',
                    quadrant: (['good_call_good_luck', 'good_call_bad_luck', 'bad_call_good_luck', 'bad_call_bad_luck']
                        .includes(String(call.arguments?.quadrant))
                        ? call.arguments.quadrant : 'bad_call_bad_luck') as ReviewQuadrant,
                    knowableAtEntry: Array.isArray(call.arguments?.knowableAtEntry)
                        ? call.arguments.knowableAtEntry.map((v: unknown) => String(v)) : [],
                    visibleOnlyAfterResolution: Array.isArray(call.arguments?.visibleOnlyAfterResolution)
                        ? call.arguments.visibleOnlyAfterResolution.map((v: unknown) => String(v)) : [],
                    tradeIds: Array.isArray(call.arguments?.tradeIds)
                        ? call.arguments.tradeIds.map((v: unknown) => String(v)) : [],
                    reason: asString(call.arguments?.reason),
                    ...(typeof call.arguments?.ttlDays === 'number' && Number.isFinite(call.arguments.ttlDays)
                        ? { ttlDays: call.arguments.ttlDays } : {}),
                    ...(typeof call.arguments?.ttlTrades === 'number' && Number.isFinite(call.arguments.ttlTrades)
                        ? { ttlTrades: call.arguments.ttlTrades } : {}),
                });
                if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}`);
                const rp = checked.proposal;
                content = [
                    `RULE PROPOSED (id ${rp.id}): when ${rp.when}, do ${rp.action} (${rp.direction}).`,
                    `Evidence: n=${rp.tradeIds.length} distinct trades. TTL ${rp.ttlDays}d or ${rp.ttlTrades} trades.`,
                    'The trader sees a gated confirmation card; NOTHING is active until they confirm it. No rule was applied by this call.',
                ].join(' ');
                break;
            }
            case 'refresh_journal_review': {
                // GAP-b: the trader asked (through the seat) for a fresh read
                // of their own record. The synthesis is App's own debounced
                // regeneration — the SAME path every logged trade triggers —
                // reached through the event App listens for. No rows are
                // written here and nothing settles.
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('august:journal-refresh'));
                }
                content = 'JOURNAL REVIEW REFRESH REQUESTED: the AI review (pattern memory, confluence, per-model attribution, insights) re-runs from the current trade log (debounced ~1.2s) and lands in the Journal. No rows were written by this call.';
                break;
            }
        default:
            throw new Error(`runJournalTool: ${call.name} is not one of its tools`);
    }
    return { content, pagingTail: '' };
}
