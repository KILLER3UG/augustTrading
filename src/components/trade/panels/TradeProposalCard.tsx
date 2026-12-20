/**
 * TradeProposalCard — the model's presented trade plan rendered as the
 * DECISION CARD (redesign Phase 3): **Approve / Reject / Ask-why**, one tap
 * each, no modal.
 *
 * Approve is the trader's "log + monitor": it runs the SAME gated human path
 * the old "Track this trade" ran (gate scan, planId dedupe, PENDING row),
 * then App enqueues the approval-receipt harness turn so the model learns the
 * decision in conversation, and a short UNDO window opens (the receipt and
 * the window live in `services/trade/tradeDecision`).
 *
 * Approve is never silent about a market that moved: the card checks the
 * live mark against the proposed entry (staleness) at render time, and a
 * stale plan needs a re-confirm tap — "Re-confirm: approve anyway" — with
 * the drift printed on the card.
 *
 * Reject records a decline (the HOLD ledger) with an optional reason typed
 * on the card. Ask-why pre-fills the composer with a pushback prompt — the
 * host wires it through its draft setter, so nothing here touches the
 * composer directly.
 *
 * The double-log guard and the disposition map stay in the dock (they live at
 * module scope so a 'logged' plan survives an unmount/remount); this card
 * only reflects `canLog` and forwards the taps.
 */

import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle } from '../../shared/Icons';
import Disclosure from '../../shared/Disclosure';
import type { TradeProposal } from '../../../services/trade/proposedTrade';
import { computeRrRatio, buildTradePlan, proposedTicketSize } from '../../../services/trade/proposedTrade';
import { resolveProposalSizingInputs } from '../../../services/trade/equityBaseCore';
import { formatPaperFillAssumptions, PAPER_EXECUTION_RECEIPT } from '../../../services/tracking/paperExecution';
import { assessProposalStaleness, undoWindowOf } from '../../../services/trade/tradeDecision';
import { toneClass } from '../../../utils/runStatus';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';
import { computeProposalLiveDrift } from '../../../services/trade/toolVisualCore';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { getCachedPaperAccountView } from '../../../services/paper/PaperBrokerService';
import type { PaperReceipt } from '../../../services/paper/paperCore';
import { defaultLeverage } from '../../../utils/conversationUtils';
import { computeLiquidationBuffer } from '../../../utils/ticketSize';
import { AdversaryReview, AdversaryVerdict } from './TradeProposalAdversary';
import {
    HarnessMathDrawer, ModelStatedSizeLine, ProposalLevelTiles, ProposalMetricsGrid, RiskRewardBar, proposalRiskReward,
    type ProposalHighlightLevel,
} from './TradeProposalMath';
import { formatProposalR } from '../../../utils/proposalFormatCore';
import { fmtPrice } from '../../../utils/formatters';
import { PaperExecuteButton, PaperReceiptLine, usePaperExecution } from './TradeProposalPaperExecution';

export { buildPaperOrderFromProposal } from './TradeProposalPaperExecution';

export interface TradeProposalCardProps {
    proposal: TradeProposal;
    /** This card's transcript entry id — the key the undo window is stored
     *  under (module scope, so it survives the virtualized list remounting
     *  the card mid-window). */
    entryId?: string;
    /** A journal is attached (App passed onLogProposedTrade) — without it the
     *  Approve button is hidden and only Reject / Ask-why show. */
    canLog: boolean;
    /** The approve click is awaiting the gate scan. The button is disabled
     *  and labelled for what it is waiting on, so a slow scan never reads as
     *  a dead button — the failure mode this whole surface was built to
     *  avoid. */
    awaitingLog?: boolean;
    /** The leverage the suggested size is computed against. Defaults to the
     *  app-wide default; a host that knows the conversation's leverage should
     *  pass it, because the exchange's notional ceiling depends on it. */
    leverage?: number;
    /** The freshest live mark FOR THE GIVEN SYMBOL — the card asks for its
     *  own `proposal.symbol`, and the host answers with that coin's mark or
     *  null (`services/trade/symbolMark` › `liveMarkForSymbol`), never the
     *  viewed chart's price for another coin. Null or absent ⇒ no drift, no
     *  SL-breach alarm and no distance claim (the age half of staleness still
     *  applies). */
    getMark?: (symbol: string) => number | null;
    /** When the plan was presented (the transcript entry's timestamp), for
     *  the validity-window half of the staleness check. */
    presentedAt?: number;
    /** Repaint trigger: the undo window lives at module scope, so the host
     *  bumps this after an approve/undo for the card to re-read it. */
    undoTick?: number;
    /** The undo window lapsed while this card was showing it — the host must
     *  re-render so the settled logged row replaces the card (without this,
     *  the card would fall back to live Approve buttons over an already-
     *  logged plan). */
    onUndoWindowClose?: () => void;
    onApprove: () => void;
    onReject: (reason?: string) => void;
    onAskWhy: () => void;
    /** Reverse this approval inside the undo window. Absent ⇒ no undo row. */
    onUndo?: () => void;
    /**
     * A caution printed on the card, in the app's own words, when the plan is
     * sound but the TURN that carried it was not — a run that stopped after
     * presenting the plan never delivered the rest of the reasoning.
     *
     * It deliberately does NOT disable or hide "Approve". The plan object
     * is machine-built and gate-checked; what went missing is the prose around
     * it. Removing a working control because something adjacent failed is the
     * inert-button failure mode this app already guards elsewhere, and it leaves
     * the trader to conclude logging is broken in general. So: say what is
     * incomplete, and let the trader decide.
     */
    logNote?: string;
    /** The session guard's refusal of ANY new log right now (daily loss
     *  consumed, trade cap reached, streak pause, post-loss cooldown). The
     *  host computes it over the journal; the log writer refuses on the same
     *  computation, so the disabled button and the writer cannot disagree.
     *  Unlike the gate refusal this is about the SESSION, not the plan — the
     *  recourse is a risk-change card, not a different plan. */
    guardBlock?: string | null;
    /** Non-blocking session-guard lines (budget used, equity unset). */
    guardWarnings?: string[];
    /** True when read-only Plan Mode is active — shows conscious unlock control. */
    planMode?: boolean;
    /** Disable Plan Mode without clearing this card. */
    onUnlockPlanMode?: () => void;
    /** Optional override for whether Paper Mode is active (defaults to local PaperBroker config). */
    paperEnabled?: boolean;
    /** Optional override for deterministic paper execution testing. */
    onPaperExecute?: (proposal: TradeProposal) => Promise<PaperReceipt>;
    /** Hovering or focusing a level tile names that level, so the chart can
     *  spotlight the same line; `null` clears it. Absent ⇒ tiles are inert. */
    onHighlightLevel?: (level: ProposalHighlightLevel) => void;
}

/** The plain-English name of what the plan does — a beginner reads "Plan to
 *  buy", not "Long". A playbook or skill names the setup when one exists. */
export const proposalSetupLabel = (proposal: Pick<TradeProposal, 'direction' | 'skillSlug'>): string =>
    proposal.skillSlug
        ? humanizeSkillTitle('', proposal.skillSlug)
        : proposal.direction === 'Long' ? 'Plan to buy' : 'Plan to sell';

const TradeProposalCard: React.FC<TradeProposalCardProps> = ({
    proposal, entryId, canLog, awaitingLog = false, leverage, logNote,
    guardBlock = null, guardWarnings = [], planMode = false, onUnlockPlanMode,
    paperEnabled, onPaperExecute, onHighlightLevel,
    getMark, presentedAt, undoTick = 0, onUndoWindowClose, onApprove, onReject, onAskWhy, onUndo,
}) => {
    // The card shows levels the moment the model names them, but the probability,
    // the confidence tier and any grade come ONLY from the one plan object —
    // the same builder the journal row runs, so the card can never quote a
    // number the row disagrees with.
    const plan = proposal.gate ? buildTradePlan(proposal) : null;
    // The SUGGESTED size — the trader's own equity and risk % against this
    // plan's stop distance. It is shown only once the gate has answered, so
    // the number never changes under the trader while the scan runs.
    const lev = leverage ?? defaultLeverage();
    const liquidated = computeLiquidationBuffer(String(proposal.entry), String(proposal.stopLoss), lev);
    const settings = getHarnessSettings();
    // The ticket must say which equity base it used. Live is the trader's
    // configured equity, and an unset one stays UNSET — a cached paper account
    // exists (`enabled` defaults true) long before the trader sizes anything in
    // it, so borrowing its default 10k silently sized a live ticket from a
    // simulation. Only a paper ticket (`simulated !== false`) may use the paper
    // account, and then the tag names it.
    const paperView = getCachedPaperAccountView();
    const paperTicket = proposal.simulated !== false;
    // ONE sizing-input resolver shared with `present_trade` (O-170): live manual
    // equity wins when set, otherwise a paper ticket uses paper equity, and a
    // fixed `riskAmountUsd` applies consistently on both receipt and card.
    const sizingInputs = resolveProposalSizingInputs({
        paperTicket,
        manualEquityUsd: settings.equityUsd,
        paperEquityUsd: paperView?.equity,
        paperOpenPositions: paperView?.openPositions,
        settingsRiskPercent: settings.riskPercent,
        settingsRiskAmountUsd: settings.riskAmountUsd,
        leverage: lev,
    });
    const equityBasis = sizingInputs.equityBasis;
    const refused = proposal.gate?.refusal;
    // The gate's plan-shape bands (E-57 §5). These never disable the Log button:
    // a stop distance is the trader's judgement, so the app PROPOSES a caution
    // and the journal row keeps it. Only `refused` — the trader's own edge floor
    // or an inverted plan — stops a click.
    const cautions = proposal.gate?.warnings ?? [];
    const size = plan && !refused
        ? proposedTicketSize(proposal, sizingInputs.equityUsd, sizingInputs.leverage, sizingInputs.riskPercent, sizingInputs.riskAmountUsd)
        : null;
    // What the MODEL said about size is kept separate from the suggestion: the
    // trader's ticket is the app's number, and the model's is a claim to
    // compare it against (`ModelStatedSizeLine` reads it from the rationale).

    // STALENESS — read at render time (the card re-renders on every store
    // emit, so the mark is fresh whenever the trader is looking at it). A
    // stale plan does not block the approval: it names the drift and makes
    // the approval an explicit re-confirm.
    // The mark is asked for BY THIS PLAN'S SYMBOL: a ZEC card on a BTC chart
    // must read ZEC or nothing (an unverified drift), never BTC's price.
    const liveMark = getMark?.(proposal.symbol) ?? null;
    const staleness = assessProposalStaleness({
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        mark: liveMark,
        presentedAt: presentedAt ?? null,
    });
    const liveDrift = computeProposalLiveDrift(proposal, liveMark);
    const [staleAcknowledged, setStaleAcknowledged] = useState(false);
    const needsStaleConfirm = staleness.stale && !staleAcknowledged;
    const [sensorExpanded, setSensorExpanded] = useState(() => (proposal.conflictFlags?.length ?? 0) >= 2);
    const [rejecting, setRejecting] = useState(false);
    // "Details & math" — the pro numbers fold away for a beginner. A standing
    // adversary VETO is a decision blocker, so the drawer starts OPEN then.
    const [detailsOpen, setDetailsOpen] = useState(
        () => proposal.adversary?.verdict === 'VETO' && !proposal.adversary.overridden);
    const rejectInputRef = useRef<HTMLInputElement | null>(null);
    useEffect(() => {
        if (rejecting) rejectInputRef.current?.focus();
    }, [rejecting]);

    // The undo window — module-scope, read through the host's tick so an
    // approve (here or on a remount of this card) repaints it. A second-by-
    // second local clock runs only while a window is open.
    void undoTick;
    const undo = entryId ? undoWindowOf(entryId) : undefined;
    const [, setUndoClock] = useState(0);
    useEffect(() => {
        if (!undo) return;
        const t = setInterval(() => {
            // The window self-clears at its deadline; the tick notices and
            // tells the host, so the settled logged row replaces this card
            // instead of the buttons re-appearing over a logged plan.
            if (entryId && !undoWindowOf(entryId)) {
                setUndoClock(c => c + 1);
                onUndoWindowClose?.();
            } else {
                setUndoClock(c => c + 1);
            }
        }, 1000);
        return () => clearInterval(t);
    }, [!!undo, undo?.rowId]);

    // The optional decline reason — one compact line above the actions, read
    // by the Reject tap. A decline without a reason is still a decline.
    const [declineReason, setDeclineReason] = useState('');

    // Paper execution state lives in `usePaperExecution` (PaperBrokerService /
    // paperCore enforce the risk walls, L2 pricing and skillSlug attribution).
    const { isPaperEnabled, paperBusy, paperReceipt, handlePaperExecute } = usePaperExecution({
        proposal,
        planMode,
        refused,
        guardBlock,
        riskPercent: settings.riskPercent,
        leverage: lev,
        paperEnabled,
        onPaperExecute,
    });

    const secondsLeft = undo ? Math.max(1, Math.ceil(undo.msLeft / 1000)) : 0;
    // The planned R:R chip. Sub-1 ratios quote TWO decimals: the canonical
    // builder rounds to 2, and re-rounding 0.05 to one digit printed "0.1:1"
    // — a chip that overstated the plan's reward 2× against the gate's own
    // "R:R ratio (0.05)" line. One number, one precision per magnitude.
    const rr = computeRrRatio(proposal);
    const { riskUsd, rewardR, isNet } = proposalRiskReward(proposal, rr, size);
    // ROW 2's PRESENT items, in order. The dividers are joined BETWEEN them at
    // render, so a non-simulated proposal without a playbook never opens with
    // a leading `·` — per-fragment dividers fired on every rendered item
    // regardless of the position it landed in.
    const statusLineItems: Array<{ key: string; node: React.ReactNode }> = [];
    if (proposal.simulated !== false) {
        statusLineItems.push({
            key: 'simulated',
            node: (
                <span data-testid="simulated-badge" className="uppercase tracking-wider">
                    Simulated
                </span>
            ),
        });
    }
    if (proposal.skillSlug) {
        statusLineItems.push({
            key: 'playbook',
            node: (
                <span data-testid="proposal-playbook-chip">
                    Playbook: {humanizeSkillTitle('', proposal.skillSlug)}
                </span>
            ),
        });
    }
    // The adversary reviewer's verdict — an isolated read-only seat read of
    // the plan against the tape. The objections live in the detail line below.
    if (proposal.adversary) {
        statusLineItems.push({
            key: 'adversary',
            node: <AdversaryVerdict adversary={proposal.adversary} />,
        });
    }
    if (proposal.conflictFlags !== undefined && proposal.conflictFlags.length === 0) {
        statusLineItems.push({
            key: 'sensor',
            node: (
                <span data-testid="proposal-conflict-sensor" className="uppercase tracking-wider">
                    Sensor clear
                </span>
            ),
        });
    }
    // Everything that stands between the trader and an approve, in one panel.
    const gateUnavailable = proposal.gate?.status === 'unavailable' && !refused;
    const hasBlockers = !!(liveDrift?.slBreached || refused || guardBlock || staleness.stale || gateUnavailable);
    // Everything that is worth knowing but does not stop a click, in one list.
    const cautionLines: Array<{ key: string; text: string; testId?: string }> = [
        ...cautions.map((text, i) => ({ key: `gate-${i}`, text })),
        ...(guardBlock ? [] : guardWarnings.map((text, i) => ({ key: `guard-${i}`, text, testId: 'proposal-guard-warning' }))),
        ...(logNote ? [{ key: 'log-note', text: logNote, testId: 'proposal-log-note' }] : []),
    ];
    return (
    <div className="motion-card-enter mt-1 rounded-lg border border-hairline bg-surface-panel/50 p-3" data-testid="trade-proposal-card">
        {/* ROW 1 — one scannable line: coin, direction, the plain-English
            setup, the live drift, and the R:R pill right-aligned. */}
        <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-ui-sm font-semibold text-zinc-100">{proposal.symbol}</span>
            <span
                data-testid="proposal-direction"
                className={`rounded-badge px-1.5 py-0.5 text-ui-xs font-semibold ${proposal.direction === 'Long' ? `${toneClass('positive', 'surface')} ${toneClass('positive')}` : `${toneClass('negative', 'surface')} ${toneClass('negative')}`}`}
            >
                {proposal.direction}
            </span>
            <span className="min-w-0 truncate text-ui-sm text-zinc-400" data-testid="proposal-setup-label">{proposalSetupLabel(proposal)}</span>
            {liveDrift && (
                <span
                    data-testid="proposal-live-drift"
                    className={`rounded-badge border px-1.5 py-0.5 font-mono text-ui-2xs tabular-nums ${
                        liveDrift.slBreached
                            ? `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`
                            : liveDrift.favorable
                                ? `border-hairline ${toneClass('positive')}`
                                : 'border-hairline text-zinc-400'
                    }`}
                >
                    {liveDrift.driftLabel}
                </span>
            )}
            {rewardR > 0 && (
                <span
                    data-testid="proposal-rr-pill"
                    title={isNet ? 'Net of fees and funding (harness math)' : 'Planned reward to the first target'}
                    className="ml-auto rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-mono text-ui-xs font-medium tabular-nums text-zinc-200"
                >
                    {formatProposalR(rewardR)}
                </span>
            )}
        </div>
        {/* ROW 2 — the quiet inline status line: dot-separated facts, no chips.
            The 5-CHECK SENSOR drawer stays a full-width block below when at
            least one conflict flag fires; a clear sensor reads inline. */}
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-ui-2xs text-zinc-500">
            {statusLineItems.map((item, i) => (
                <React.Fragment key={item.key}>
                    {i > 0 && <span aria-hidden="true" className="text-zinc-700">·</span>}
                    {item.node}
                </React.Fragment>
            ))}
            {plan ? (
                <span className="ml-auto uppercase tracking-wider" data-testid="proposal-confidence">
                    {plan.probability}% · {plan.confidence} confidence
                </span>
            ) : (
                <span className="ml-auto uppercase tracking-wider text-zinc-600" data-testid="proposal-gate-pending">
                    gate: checking…
                </span>
            )}
        </div>
        {proposal.conflictFlags !== undefined && proposal.conflictFlags.length > 0 && (
            <div
                data-testid="proposal-conflict-sensor"
                className="mt-1.5 rounded-control border border-hairline bg-surface-page px-2 py-1"
            >
                <button
                    type="button"
                    aria-expanded={sensorExpanded}
                    onClick={() => setSensorExpanded(v => !v)}
                    className="flex min-h-6 w-full cursor-pointer items-center justify-between gap-2 text-left font-mono text-ui-2xs uppercase tracking-wider text-zinc-300"
                >
                    <span className={proposal.conflictFlags.length >= 2 ? toneClass('negative') : 'text-zinc-300'}>
                        {proposal.conflictFlags.length === 1
                            ? '1 caution flag'
                            : `${proposal.conflictFlags.length} conflict flags · adversary engaged`}
                    </span>
                    <span className="shrink-0 text-zinc-500">
                        5-check sensor {sensorExpanded ? '▾' : '▸'}
                    </span>
                </button>
                <div className="motion-collapse-grid" data-open={sensorExpanded ? 'true' : 'false'} aria-hidden={!sensorExpanded}>
                    <div>
                        <ul className="mt-1 space-y-0.5 border-t border-hairline pt-1">
                            {proposal.conflictFlags.map((f, idx) => (
                                <li key={`${f.id}-${idx}`} className="text-ui-2xs leading-4 text-zinc-400">
                                    <span className={f.severity === 'high' ? `font-medium ${toneClass('negative')}` : 'font-medium text-zinc-200'}>
                                        {f.label}:
                                    </span>{' '}
                                    {f.detail}
                                </li>
                            ))}
                        </ul>
                    </div>
                </div>
            </div>
        )}
        <RiskRewardBar riskUsd={riskUsd} rewardR={rewardR} />
        <ProposalLevelTiles proposal={proposal} onHighlightLevel={onHighlightLevel} />
        {hasBlockers && (
            // DECISION BLOCKERS FIRST (the audit's hierarchy fix), in ONE
            // hairline panel: a gate refusal, a standing session guard, a
            // breached stop, a stale plan or an unmeasurable gate is the first
            // thing the trader must read — above the rationale and the sizing.
            // One panel with one line each, not a stack of boxes: four bordered
            // alerts in a row read as four emergencies and drown the plan.
            <div className="mt-2 space-y-1 rounded-control border border-hairline bg-surface-page px-2.5 py-2" data-testid="proposal-blockers">
                {liveDrift?.slBreached && (
                    <p
                        role="alert"
                        data-testid="proposal-sl-breached"
                        className={`text-ui-dense font-medium leading-relaxed ${toneClass('negative', 'softText')}`}
                    >
                        Price breached the stop — re-audit before entering{' '}
                        <span className="font-mono tabular-nums">(mark {fmtPrice(liveDrift.markPrice)} vs stop {fmtPrice(proposal.stopLoss)})</span>
                    </p>
                )}
                {refused && (
                    <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-refused">
                        Refused — {refused}
                    </p>
                )}
                {guardBlock && (
                    // The session guard refuses every new log — the card prints the
                    // standing reason and Approve stays down. Same treatment as a
                    // gate refusal: deterministic, no same-moment override.
                    <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-guard-block">
                        Session guard — {guardBlock}
                    </p>
                )}
                {staleness.stale && (
                    // The market moved away from the proposed entry, or the plan
                    // outlived its validity window. Approving is still the trader's
                    // call — but it is a RE-CONFIRM with the drift on screen, never a
                    // silent one.
                    <div data-testid="proposal-stale">
                        {staleness.reasons.map((r, i) => (
                            <p key={i} className="text-ui-dense leading-relaxed text-zinc-300">{r}</p>
                        ))}
                        {!staleAcknowledged && (
                            <p className="mt-0.5 font-mono text-ui-2xs text-zinc-500">
                                Approving asks for a re-confirm because of this.
                            </p>
                        )}
                    </div>
                )}
                {gateUnavailable && (
                    // Fail closed: an unmeasurable plan is never quietly logged. The
                    // handler asks for an explicit confirm, and the row it writes is
                    // stamped `gate:unavailable` — never confidenceCap 0.
                    <p className="text-ui-dense leading-relaxed text-zinc-300" data-testid="proposal-gate-unavailable">
                        Gate could not be checked ({proposal.gate?.reason}) — approving asks you to confirm, and the row is recorded UNCAPPED.
                    </p>
                )}
            </div>
        )}
        {proposal.invalidation && (
            // The invalidation is the plan's own falsifier — the thing the
            // trader is approving the harness to watch for. Print it, don't
            // bury it in the rationale.
            <p className="mt-2 text-ui-dense leading-relaxed text-zinc-400" data-testid="proposal-invalidation">
                <span className="font-mono text-ui-2xs uppercase tracking-wider text-zinc-500">Invalidated if </span>
                {proposal.invalidation}
            </p>
        )}
        {proposal.rationale && <p className="mt-1.5 text-ui-dense leading-relaxed text-zinc-400">{proposal.rationale}</p>}
        {cautionLines.length > 0 && (
            // ONE disclosure for every caution on the plan — the gate's shape
            // bands, the session's budget lines and a stopped run's note. The
            // first caution's own words ride the summary, so the one that
            // matters most is read without a click; the rest wait one tap away
            // instead of stacking paragraphs over the decision.
            <Disclosure
                testId="proposal-cautions"
                className="mt-2"
                summaryClassName="flex cursor-pointer items-baseline gap-1.5 text-ui-dense leading-relaxed text-zinc-300 hover:text-zinc-100"
                bodyClassName="mt-1 space-y-1 border-l border-hairline pl-2.5 text-ui-dense leading-relaxed text-zinc-400"
                label={`${cautionLines.length} caution${cautionLines.length === 1 ? '' : 's'} about this plan`}
                summary={(
                    <>
                        <span className="shrink-0 font-mono text-ui-2xs uppercase tracking-wider text-zinc-500">
                            {cautionLines.length} caution{cautionLines.length === 1 ? '' : 's'}
                        </span>
                        <span className="min-w-0 truncate">{cautionLines[0].text}</span>
                    </>
                )}
            >
                {cautionLines.map(c => <p key={c.key} data-testid={c.testId}>{c.text}</p>)}
            </Disclosure>
        )}
        {proposal.simulated !== false && (
            <p
                data-testid="fill-assumptions"
                className="mt-2 font-mono text-ui-2xs text-zinc-500"
            >
                {formatPaperFillAssumptions(proposal.fillAssumptions)} · {PAPER_EXECUTION_RECEIPT}
            </p>
        )}
        {/* DETAILS & MATH — the pro numbers, one click away: liquidation
            buffer, size, fee/funding harness math, the adversary's read and
            what the model itself said about size. Kept MOUNTED while closed
            (the collapse grid hides it), so every testid stays reachable. */}
        <div className="mt-2 border-t border-hairline pt-1.5">
            <button
                type="button"
                data-testid="proposal-details-toggle"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(v => !v)}
                className="inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
                Details &amp; math
                <span aria-hidden="true" className={`transition-transform duration-150 ${detailsOpen ? 'rotate-180' : ''}`}>▾</span>
            </button>
            <div className="motion-collapse-grid" data-open={detailsOpen ? 'true' : 'false'} aria-hidden={!detailsOpen}>
                <div>
                    <div className="space-y-1.5 pt-1.5">
                        <ProposalMetricsGrid proposal={proposal} rr={rr} size={size} equityBasis={equityBasis} liquidated={liquidated} lev={lev} />
                        {proposal.math && <HarnessMathDrawer math={proposal.math} liquidated={liquidated} />}
                        {proposal.adversary && <AdversaryReview adversary={proposal.adversary} />}
                        <ModelStatedSizeLine rationale={proposal.rationale} />
                    </div>
                </div>
            </div>
        </div>
        {undo ? (
            // INSIDE THE UNDO WINDOW: the approval landed (the row is in the
            // journal, the receipt is queued) and the trader may still reverse
            // it — one tap, no dialog. When the window lapses this swaps to
            // the settled logged row the host renders beside it.
            <div className="mt-2.5 flex items-center gap-2 rounded-control border border-hairline bg-surface-page p-2" data-testid="proposal-undo-window">
                <CheckCircle className="h-3.5 w-3.5 shrink-0 text-zinc-300" aria-hidden="true" />
                <span className="text-ui-dense text-zinc-200">
                    Approved{undo.planId ? ` — plan ${undo.planId} is logged and monitored` : ' — logged and monitored'}.
                </span>
                {onUndo && (
                    <button type="button" onClick={onUndo}
                        className="ml-auto h-7 shrink-0 rounded-control border border-line bg-zinc-800 px-2.5 text-ui-dense text-zinc-200 transition-colors hover:bg-surface-page"
                        data-testid="proposal-undo">
                        Undo ({secondsLeft}s)
                    </button>
                )}
            </div>
        ) : (
            <div className="mt-2.5">
                <div
                    className={`motion-collapse-grid ${rejecting ? 'pointer-events-auto' : 'pointer-events-none'}`}
                    data-open={rejecting ? 'true' : 'false'}
                    aria-hidden={!rejecting}
                >
                    <div>
                        <div className="mb-2 flex items-center gap-1.5">
                            <input
                                ref={rejectInputRef}
                                type="text"
                                tabIndex={rejecting ? 0 : -1}
                                value={declineReason}
                                onChange={e => setDeclineReason(e.target.value)}
                                onKeyDown={e => {
                                    if (e.key === 'Enter') {
                                        e.preventDefault();
                                        onReject(declineReason.trim() || undefined);
                                        setRejecting(false);
                                    } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        setRejecting(false);
                                    }
                                }}
                                placeholder="Optional: why skip? (kept in your hold ledger)"
                                maxLength={300}
                                className="h-7 min-w-0 flex-1 rounded-control border border-hairline bg-surface-page px-2 text-ui-dense text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-500 focus:outline-none"
                                data-testid="proposal-decline-reason"
                            />
                            <button
                                type="button"
                                tabIndex={rejecting ? 0 : -1}
                                onClick={() => {
                                    onReject(declineReason.trim() || undefined);
                                    setRejecting(false);
                                }}
                                data-testid="proposal-confirm-reject"
                                className={`h-7 shrink-0 rounded-control border ${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} px-2.5 text-ui-dense font-medium ${toneClass('negative', 'softText')} transition-colors hover:bg-zinc-800 active:scale-[0.98]`}
                            >
                                Confirm skip
                            </button>
                            <button
                                type="button"
                                tabIndex={rejecting ? 0 : -1}
                                onClick={() => setRejecting(false)}
                                className="h-7 shrink-0 rounded-control border border-hairline bg-surface-panel/50 px-2 text-ui-dense text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                            >
                                Cancel
                            </button>
                        </div>
                    </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {canLog && (
                        <button type="button"
                            onClick={() => {
                                if (planMode) return;
                                if (needsStaleConfirm) { setStaleAcknowledged(true); return; }
                                onApprove();
                            }}
                            disabled={planMode || awaitingLog || !!refused || !!guardBlock}
                            title={planMode
                                ? 'Plan Mode is active (read-only). Click "Unlock execution" to track this plan.'
                                : refused
                                    ? 'The gate refused this plan; the reason is printed above.'
                                    : guardBlock
                                        ? 'The session guard stands down; the reason is printed above.'
                                        : undefined}
                            data-testid="proposal-approve"
                            className="h-7 rounded-control bg-zinc-100 px-3 text-ui-dense font-medium text-zinc-950 transition-colors hover:bg-white active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-400">
                            {planMode
                                ? 'Locked (Plan Mode)'
                                : refused
                                ? 'Refused by the gate'
                                : guardBlock
                                    ? 'Guard stands down'
                                    : awaitingLog
                                    ? 'Checking the gate…'
                                    : needsStaleConfirm
                                        ? 'Re-confirm: track anyway'
                                        : 'Track plan'}
                        </button>
                    )}
                    <PaperExecuteButton
                        planMode={planMode}
                        isPaperEnabled={isPaperEnabled}
                        paperBusy={paperBusy}
                        refused={refused}
                        guardBlock={guardBlock}
                        paperReceipt={paperReceipt}
                        onExecute={handlePaperExecute}
                    />
                    {planMode && onUnlockPlanMode && (
                        <button
                            type="button"
                            onClick={onUnlockPlanMode}
                            data-testid="plan-mode-unlock-btn"
                            className="h-7 rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-800"
                        >
                            Unlock execution
                        </button>
                    )}
                    <button type="button"
                        onClick={() => setRejecting(v => !v)}
                        disabled={awaitingLog}
                        data-testid="proposal-reject"
                        className="h-7 rounded-control border border-hairline bg-surface-panel/50 px-2.5 text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40">
                        Skip
                    </button>
                    <button type="button"
                        onClick={onAskWhy}
                        disabled={awaitingLog}
                        data-testid="proposal-ask-why"
                        className="h-7 rounded-control px-2.5 text-ui-dense text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40">
                        Ask why
                    </button>
                    <span className="ml-auto font-mono text-ui-2xs text-zinc-600">
                        nothing is tracked until you say so
                    </span>
                </div>
                {paperReceipt && <PaperReceiptLine receipt={paperReceipt} />}
            </div>
        )}
    </div>
    );
};

/** The settled counterpart: a plan the trader already approved, left in the
 *  transcript so it can never be clicked twice — shown once the undo window
 *  has lapsed. */
export const TradeProposalLoggedRow: React.FC = () => (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-ui-xs font-semibold uppercase tracking-wider text-zinc-300"
        data-testid="proposal-logged-row">
        <CheckCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span
            data-testid="simulated-badge"
            className="rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-mono text-ui-2xs uppercase tracking-wider text-zinc-300"
        >
            Simulated
        </span>
        <span>✓ Approved — tracking this simulated trade; nothing executed on any exchange.</span>
    </p>
);

/** The running turn's stand-in for its plan card: one quiet line under the
 *  work card. The card itself mounts under the answer once the turn settles
 *  (`proposalSlotOf`), so it never lands between steps the model is still
 *  taking — and the trader still knows a plan is coming. */
export const TradeProposalPendingRow: React.FC<{ proposal: Pick<TradeProposal, 'symbol' | 'direction'> }> = ({ proposal }) => (
    <p className="flex items-center gap-1.5 text-ui-dense leading-5 text-zinc-500" data-testid="proposal-pending-row">
        <CheckCircle className="h-3 w-3 shrink-0 text-zinc-600" aria-hidden="true" />
        <span className="min-w-0 truncate">
            Plan ready · <span className="font-mono text-zinc-400">{proposal.symbol}</span> {proposal.direction} — shown under the answer when the turn finishes
        </span>
    </p>
);

export default TradeProposalCard;
