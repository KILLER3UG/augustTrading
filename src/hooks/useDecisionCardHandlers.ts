/**
 * useDecisionCardHandlers — every decision card's writer, in one place.
 *
 * Extracted from App.tsx (plan O-105). The agent PROPOSES a plan, a risk
 * change, an AI-setting change, a strategy activation, a session plan, a
 * trading rule, a settlement fix or a trade action; the card records the
 * proposal and writes nothing. These handlers are the only place a trader's
 * confirm / dismiss / revert turns into a write, and each one goes through the
 * SAME writer the trader's own screen uses.
 *
 * The hook returns ONE memoised `DecisionCardHandlers` object, and the shell
 * hands that object down whole (SurfaceOutlet → TradeView → the Chart AI dock),
 * so a new card's handler is added here and in the dock that renders it —
 * never re-listed prop by prop through the layers in between.
 *
 * Moved verbatim: the callbacks, their dependency lists and their comments are
 * the ones App owned, so no write is re-timed.
 */

import { useCallback, useEffect, useMemo, type MutableRefObject } from 'react';
import { MessageRole, TradeOutcome, type LoggedTrade, type Message } from '../types';
import { buildProposedTradeMessage, type TradeProposal } from '../services/trade/proposedTrade';
import { ensureStamp } from '../services/trade/proposalGate';
import { confirmSettlementCorrection, dismissSettlementCorrection, type SettlementCorrectionProposal } from '../services/trade/settlementCorrection';
import { confirmTradeAction, dismissTradeAction, type TradeActionProposal } from '../services/trade/tradeActionProposal';
import {
    formatApprovalReceiptForModel, formatApprovalUndoneForModel,
    markApprovalReceipt, clearApprovalReceipt, hasApprovalReceipt, recordTraderDecline,
} from '../services/trade/tradeDecision';
import {
    confirmRiskChange, dismissRiskChange, markRiskRevertWindow, riskRevertOf,
    clearRiskRevertWindow, formatRiskChangeAppliedForModel, formatRiskChangeRevertedForModel,
    type RiskChangeProposal,
} from '../services/trade/riskChangeProposal';
import {
    confirmAiSettingChange, dismissAiSettingChange, markAiSettingRevertWindow, aiSettingRevertOf,
    clearAiSettingRevertWindow, formatAiSettingAppliedForModel, formatAiSettingRevertedForModel,
    setHybridIntelligenceMirror,
    type AiSettingProposal,
} from '../services/trade/aiSettingProposal';
import {
    confirmStrategyActivation, dismissStrategyActivation, markStrategyRevertWindow, strategyRevertOf,
    clearStrategyRevertWindow, formatStrategyActivationAppliedForModel, formatStrategyActivationRevertedForModel,
    restorePendingStrategyActivation, type StrategyActivationProposal,
} from '../services/trade/strategyActivation';
import {
    confirmSessionPlan, dismissSessionPlan, revertSessionPlan, markSessionPlanRevertWindow, sessionPlanRevertOf,
    formatSessionPlanAppliedForModel, formatSessionPlanRevertedForModel,
    readActiveSessionPlan, type SessionPlanProposal,
} from '../services/trade/sessionPlan';
import {
    confirmRuleProposal, dismissRuleProposal, revertRuleProposal, markRuleRevertWindow, ruleProposalRevertOf,
    formatRuleAppliedForModel, formatRuleRevertedForModel,
    pruneExpiredRules, type RuleProposal,
} from '../services/learning/candidateRuleLoop';
import { setStrategyStatus, type StrategyStatus } from '../services/learning/strategyStore';
import { assessSession, applyDailyStanddownLatch, guardEnforcement } from '../services/validation/SessionGuardService';
import * as chatStore from '../services/trade/chatStore';
import * as levelWatch from '../services/trade/levelWatchService';
import type { useToastActions } from '../components/shared/Toast';
import type { useConfirmDialog } from '../components/shared/ConfirmDialog';
import type { useTradeLogging } from './useTradeLogging';
import type { UseTradeJournalActionsResult } from './useTradeJournalActions';
import { getActiveUsername } from '../utils/activeUser';
import { harnessTurn } from '../utils/harnessMarks';
import { getHarnessSettings, getSessionGuardConfig, saveHarnessSettings, type HarnessSettings } from '../utils/harnessSettings';

/** One decision card's three verbs, keyed by the proposal it was built from. */
export interface DecisionCardHandlers {
    /** Approve on the decision card → the gated log path; resolves to the
     *  journal ROW id (the undo handle) or false on refusal/cancel. */
    onLogProposedTrade: (proposal: TradeProposal, sessionId?: string) => Promise<string | false>;
    /** Reject on the decision card → records the decline (HOLD ledger);
     *  returns whether the record landed. */
    onRejectProposedTrade: (proposal: TradeProposal, reason?: string) => boolean;
    /** Undo inside the approval window → reverses the approval. */
    onUndoApproval: (decision: { rowId: string; planId?: string; entryId: string; sessionId?: string }) => void;
    /** Confirm / dismiss / revert a PROPOSED risk-limit or guard-preset
     *  change — written through the settings path the trader owns. */
    onConfirmRiskChange: (proposal: RiskChangeProposal, sessionId?: string) => void;
    onDismissRiskChange: (proposal: RiskChangeProposal) => void;
    onRevertRiskChange: (proposal: RiskChangeProposal, sessionId?: string) => void;
    onConfirmAiSettingChange: (proposal: AiSettingProposal, sessionId?: string) => void;
    onDismissAiSettingChange: (proposal: AiSettingProposal) => void;
    onRevertAiSettingChange: (proposal: AiSettingProposal, sessionId?: string) => void;
    onConfirmStrategyActivation: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    onDismissStrategyActivation: (proposal: StrategyActivationProposal) => void;
    onRevertStrategyActivation: (proposal: StrategyActivationProposal, sessionId?: string) => void;
    /** Confirm / dismiss / revert a proposed session plan. The plan persists
     *  only when the trader confirms; the card itself writes nothing. */
    onConfirmSessionPlan: (proposal: SessionPlanProposal, sessionId?: string) => void;
    onDismissSessionPlan: (proposal: SessionPlanProposal) => void;
    onRevertSessionPlan: (proposal: SessionPlanProposal, sessionId?: string) => void;
    /** Confirm / dismiss / revert a proposed trading rule. Confirm starts its
     *  TTL; a new log also prunes expired rules. */
    onConfirmRuleProposal: (proposal: RuleProposal, sessionId?: string) => void;
    onDismissRuleProposal: (proposal: RuleProposal) => void;
    onRevertRuleProposal: (proposal: RuleProposal, sessionId?: string) => void;
    /** The dock's settlement-fix and trade-action cards (audit P-6). Confirm
     *  applies through the SAME journal/watch writers a human edit uses. */
    onConfirmSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    onDismissSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    onVoidSettlementCorrection: (proposal: SettlementCorrectionProposal) => void;
    onConfirmTradeAction: (proposal: TradeActionProposal) => void;
    onDismissTradeAction: (proposal: TradeActionProposal) => void;
}

export interface UseDecisionCardHandlersArgs {
    messages: Message[];
    updateMessages: (updater: (prev: Message[]) => Message[]) => void;
    loggedTrades: LoggedTrade[];
    /** The trade-logging hook's LIVE rows — the session guard reads it after
     *  the gate-stamp await, when a `loggedTrades` closure would be stale. */
    liveLoggedTradesRef: MutableRefObject<LoggedTrade[]>;
    /** App's render-time mirror of `loggedTrades` (the rule TTL count). */
    loggedTradesRef: MutableRefObject<LoggedTrade[]>;
    activeUsernameRef: MutableRefObject<string | null>;
    trackProposedTrade: ReturnType<typeof useTradeLogging>['trackProposedTrade'];
    handleDeleteTrades: UseTradeJournalActionsResult['handleDeleteTrades'];
    handleUpdateTradeOutcome: UseTradeJournalActionsResult['handleUpdateTradeOutcome'];
    handleUpdateTradePnL: UseTradeJournalActionsResult['handleUpdateTradePnL'];
    handleUpdateTradeEntry: UseTradeJournalActionsResult['handleUpdateTradeEntry'];
    setIsHybridIntelligenceEnabled: (enabled: boolean) => void;
    confirmDialog: ReturnType<typeof useConfirmDialog>['confirm'];
    toast: ReturnType<typeof useToastActions>;
}

export const useDecisionCardHandlers = ({
    messages, updateMessages, loggedTrades, liveLoggedTradesRef, loggedTradesRef, activeUsernameRef,
    trackProposedTrade, handleDeleteTrades, handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry,
    setIsHybridIntelligenceEnabled, confirmDialog, toast,
}: UseDecisionCardHandlersArgs): DecisionCardHandlers => {
    // "Log this trade" from a Chart AI proposal → append a PENDING analysis
    // message. The outcome autopilot (useWatchAndAutopilot) registers it and
    // scores it against the real outcome, so a chat-proposed trade is tracked
    // like any other logged position.
    //
    // It awaits the gate stamp before writing anything. The plan's card and the
    // level-watch appear instantly (present_trade starts the scan and does not
    // wait), but the JOURNAL ROW is the one place a probability becomes a record,
    // so the cap has to be known here — and if the scan could not be measured,
    // logging fails CLOSED: an explicit confirm, a row stamped `gate:unavailable`,
    // and never a fabricated confidenceCap of 0.
    const handleLogProposedTrade = useCallback(async (proposal: TradeProposal, sessionId?: string): Promise<string | false> => {
        const gate = await ensureStamp(proposal, loggedTrades);
        const stamped: TradeProposal = { ...proposal, gate };
        if (gate.refusal) {
            // The card disables its own button, but a schedule, a replayed row
            // or a stale transcript can still reach this writer. The refusal is
            // the trader's own floor or an impossible plan, never a caution.
            toast.error('Plan refused by the gate', gate.refusal);
            return false;
        }
        // THE SESSION GUARD — the deterministic refusal of a NEW trade while a
        // guard rule is active (daily loss consumed, trade cap reached, streak
        // pause, post-loss cooldown). A closure read over `loggedTrades` here
        // would be stale: the stamp await above can take seconds, and a
        // settlement landing mid-await (autopilot trips the daily loss or
        // fills the cap while the trader sits on the card) must be seen. So
        // every decision point below reads the hook's LIVE ref, and the guard
        // runs at BOTH write sites: the dedupe recovery (which CREATES a row
        // when the receipt's row is gone — the bypass the independent review
        // found) and the first write. An already-logged plan resolving to its
        // existing row still needs no guard: nothing new is written. The
        // recourse is the gated path — a risk-change card loosening the limit
        // — never a same-moment override.
        const guardStateNow = () => {
            const settingsNow = getHarnessSettings();
            const config = getSessionGuardConfig();
            // F6 ruling: the daily standdown latches for the UTC day — see
            // applyDailyStanddownLatch.
            const verdict = applyDailyStanddownLatch(
                assessSession(liveLoggedTradesRef.current ?? loggedTrades, settingsNow.equityUsd, config),
                config,
            );
            return { verdict, guard: guardEnforcement(verdict) };
        };
        const guardBlockNow = (): string | null => guardStateNow().guard.block;
        if (gate.status === 'unavailable') {
            const ok = await confirmDialog({
                title: 'The gate could not be checked',
                message: `${gate.reason}. Logging now records this plan UNCAPPED, stamped gate:unavailable — its probability is NOT measured against fresh data.`,
                confirmLabel: 'Log without gate check',
                destructive: true,
            });
            if (!ok) return false;
        }
        // A Full analysis that called no market tool gets an amber notice on
        // its transcript row. Logging the plan is a second, durable claim, so
        // the warning must bind once: the trader acknowledges it here.
        const unverified = messages.some(m =>
            m.proposal?.planId === proposal.planId
            && (m.liveToolEvents?.desk ?? '').includes('NOTHING LOOKED UP'));
        if (unverified) {
            const ok = await confirmDialog({
                title: 'This plan was not checked against the tape',
                message: 'The Full analysis called no market tool before presenting this plan. Logging it records numbers the model did not look up. Log it anyway?',
                confirmLabel: 'Log unverified plan',
                destructive: true,
            });
            if (!ok) return false;
        }
        // planId dedupe, keyed on the JOURNAL ROW (`LoggedTrade.planId`) and
        // the pending card's own field — never on the headline string. The
        // dock's per-card map stops a double-click on one card; re-presenting
        // the same plan from another surface used to mint a byte-identical
        // second card because the only trace of the plan was prose.
        const duplicate = !!stamped.planId
            && (loggedTrades.some(t => t.planId === stamped.planId)
                || messages.some(m => m.planId === stamped.planId));
        if (duplicate) {
            // A prior attempt may have written the PENDING row/message but
            // failed to register the tracker. Retry registration for that
            // pending receipt; a settled plan needs nothing. The row id is
            // returned either way: one plan, one row — a replayed approval
            // resolves to the row that already exists, never a second one.
            const pendingReceipt = messages.find(m =>
                m.planId === stamped.planId && m.outcome === TradeOutcome.PENDING);
            if (pendingReceipt) {
                // The recovery CREATES a row whenever the receipt's row is
                // gone (the trader deleted it, or the crash ate the write) —
                // that is a NEW trade in the guard's terms, so the guard runs
                // here too. A row that still exists is resolution, not a new
                // write, and passes without the guard.
                const rowStillExists = liveLoggedTradesRef.current.some(t => t.id === pendingReceipt.id);
                if (!rowStillExists) {
                    const blocked = guardBlockNow();
                    if (blocked) {
                        toast.error('The session guard refuses a new trade', blocked);
                        return false;
                    }
                }
                const tracked = await trackProposedTrade(pendingReceipt);
                if (!tracked.ok) {
                    toast.error('Could not track this trade', tracked.error);
                    return false;
                }
                return pendingReceipt.id;
            }
            const loggedRow = loggedTrades.find(t => t.planId === stamped.planId);
            // No row and no pending receipt: the dedupe fired on a message
            // whose row is gone — nothing reversible exists, so the approval
            // did not land. (A SETTLED row's id is returned but the undo
            // refuses non-PENDING rows, so this can never un-settle one.)
            return loggedRow ? loggedRow.id : false;
        }


        const { guard: guardState } = guardStateNow();
        if (guardState.block) {
            toast.error('The session guard refuses a new trade', guardState.block);
            return false;
        }

        // The plan's own answer row carries the model and run identity, so the
        // accepted receipt copies them instead of arriving bare.
        const presenting = [...messages].reverse().find(m => m.role === MessageRole.AI && m.modelsUsed);
        const pendingReceipt = buildProposedTradeMessage(stamped, `proposed-${Date.now()}`, presenting);
        updateMessages(prev => [...prev, pendingReceipt]);
        // "Track this trade" writes the PENDING journal row and registers the
        // tracker. The receipt is already in the transcript; a failure keeps
        // the card live and leaves the PENDING row for the retry above.
        const tracked = await trackProposedTrade(pendingReceipt);
        if (!tracked.ok) {
            toast.error('Could not track this trade', tracked.error);
            return false;
        }
        // THE APPROVAL RECEIPT — one harness turn per decision, so the model
        // learns in the conversation that its plan was approved and which row
        // now owns it. A record, not a request: the receipt text fences
        // authority (no level moves, closes or risk changes without a fresh
        // card), and the authority tools themselves still only RECORD a
        // proposal — the structural half of the same fence.
        if (stamped.planId && !hasApprovalReceipt(stamped.planId)) {
            markApprovalReceipt(stamped.planId);
            chatStore.queueHarnessSignal(formatApprovalReceiptForModel({
                planId: stamped.planId,
                symbol: stamped.symbol,
                direction: stamped.direction,
                entry: stamped.entry,
                stopLoss: stamped.stopLoss,
                takeProfits: stamped.takeProfits,
                rowId: pendingReceipt.id,
                watchArmed: levelWatch.getArmedPlans().some(p => p.planId === stamped.planId),
                sessionGuard: guardState.warnings.length > 0 ? guardState.warnings.join(' ') : 'clear',
            }), sessionId);
        }
        return pendingReceipt.id;
    }, [updateMessages, loggedTrades, confirmDialog, messages, trackProposedTrade, toast]);

    // ── Decision-card writers, shared by BOTH chat homes (audit P-6) ──────
    // The AGENTS surface's card and the CHART AI dock's card apply through
    // these same two callbacks: the journal's own correction hooks (so a
    // confirmed correction carries correctedFrom/correctedAt/resolutionSource)
    // and the watch service (re-arm with the confirmed levels, or disarm on
    // close). The confirm half — marking the store's proposal decided — is
    // the only part that differs per surface, because each home keys its card
    // by its own row id.
    const applySettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (proposal.outcome !== undefined) handleUpdateTradeOutcome(proposal.tradeId, proposal.outcome);
        if (proposal.pnlAmount !== undefined || proposal.pnlPercent !== undefined) {
            handleUpdateTradePnL(proposal.tradeId, { pnlAmount: proposal.pnlAmount, pnlPercent: proposal.pnlPercent });
        }
        // The entry arm (GAP-a): the tape's price replaces the mis-logged one,
        // through the same journal writer a human edit calls.
        if (proposal.correctedEntry !== undefined) handleUpdateTradeEntry(proposal.tradeId, proposal.correctedEntry);
    }, [handleUpdateTradeOutcome, handleUpdateTradePnL, handleUpdateTradeEntry]);
    const applyTradeAction = useCallback((proposal: TradeActionProposal): void => {
        void (async () => {
            const { arm, disarm, getArmedPlans } = await import('../services/trade/levelWatchService');
            if (proposal.kind === 'close') {
                disarm(proposal.planId);
                return;
            }
            const plan = getArmedPlans().find(p => p.planId === proposal.planId);
            if (!plan) return;
            arm({
                ...plan,
                ...(proposal.entry !== undefined ? { entry: proposal.entry } : {}),
                ...(proposal.stopLoss !== undefined ? { stopLoss: proposal.stopLoss } : {}),
                ...(proposal.takeProfits !== undefined ? { takeProfits: proposal.takeProfits } : {}),
            }, null);
        })();
    }, []);
    /** The DOCK's confirm: settle the store's proposal, then apply. */
    const confirmDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (confirmSettlementCorrection(proposal.tradeId)) applySettlementCorrection(proposal);
    }, [applySettlementCorrection]);
    const dismissDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        dismissSettlementCorrection(proposal.tradeId);
    }, []);
    /** The VOID arm of P-6: delete the row instead of applying the correction.
     *  Gated on the store accepting the decision — the same symmetry the confirm
     *  has — so a stale or already-resolved card cannot delete a row. The
     *  journal's OWN delete path does the write (the same one the row menu
     *  calls, cascade and baseline included); the card only dismisses. */
    const voidDockSettlementCorrection = useCallback((proposal: SettlementCorrectionProposal): void => {
        if (dismissSettlementCorrection(proposal.tradeId)) handleDeleteTrades([proposal.tradeId]);
    }, [handleDeleteTrades]);
    const confirmDockTradeAction = useCallback((proposal: TradeActionProposal): void => {
        if (confirmTradeAction(proposal.planId)) applyTradeAction(proposal);
    }, [applyTradeAction]);
    const dismissDockTradeAction = useCallback((proposal: TradeActionProposal): void => {
        dismissTradeAction(proposal.planId);
    }, []);

    // ── The decision card's REJECT and UNDO (Phase 3) ──────────────────────
    /** Reject: the trader declines a presented plan. The decline lands in the
     *  SAME HOLD ledger the model's own decline_trade writes (source 'desk'),
     *  with the card's optional reason — "the trader declined this" is
     *  evidence the learning loop can read. Returns whether the record
     *  landed: false keeps the card live, so a failed write is never a
     *  silently-lost decline. */
    const handleRejectProposedTrade = useCallback((proposal: TradeProposal, reason?: string): boolean => {
        const record = recordTraderDecline(proposal, reason);
        if (!record) {
            toast.error('Decline not recorded', 'The decline ledger refused the write; the card stays decidable.');
            return false;
        }
        return true;
    }, [toast]);

    /** Undo inside the approval window: reverse the WHOLE approval, not just
     *  the row — the receipt message leaves the transcript, the plan watch
     *  disarms, and the receipt slot frees so a later re-approve is a fresh
     *  decision with a fresh receipt. Refuses a non-PENDING row: the window
     *  is short, but a replayed decision object must never un-settle a row
     *  the harness already scored. */
    const handleUndoApproval = useCallback(({ rowId, planId, sessionId }: { rowId: string; planId?: string; entryId: string; sessionId?: string }): void => {
        const row = loggedTrades.find(t => t.id === rowId);
        if (row && row.outcome !== TradeOutcome.PENDING) {
            toast.error('Cannot undo', 'This trade has already been settled — the undo window only reverses a pending approval.');
            return;
        }
        handleDeleteTrades([rowId]);
        updateMessages(prev => prev.filter(m => m.id !== rowId));
        if (planId) {
            levelWatch.disarm(planId);
            clearApprovalReceipt(planId);
        }
        chatStore.queueHarnessSignal(formatApprovalUndoneForModel({ planId, rowId }), sessionId);
    }, [loggedTrades, handleDeleteTrades, updateMessages, toast]);

    // ── The risk-limit / guard-preset card (Phase 3) ────────────────────────
    // The agent PROPOSES (propose_risk_change records a card); this is the only
    // place a confirm turns into a write, and it goes through the SAME
    // settings writer the trader's own Settings screen uses — the agent never
    // touches a risk value. The asymmetry lives on the card (one tap to
    // tighten, an explicit second tap to loosen); a confirmed change keeps a
    // revert window, and the model learns both directions in the thread.
    const handleConfirmRiskChange = useCallback((proposal: RiskChangeProposal, sessionId?: string): void => {
        // The tapped card's id must still BE the pending proposal: a slot is
        // superseded in place, and resolving by target alone let a stale
        // card's tap apply its own change while marking the newer proposal
        // confirmed (review finding F3).
        const confirmed = confirmRiskChange(proposal.target, proposal.id);
        if (!confirmed) return;
        // The bounds were checked at propose time; the write is the trader's
        // own settings path, so the value lands exactly as Settings would
        // write it.
        const next = { ...getHarnessSettings(), [proposal.target]: proposal.proposedValue } as HarnessSettings;
        saveHarnessSettings(next);
        markRiskRevertWindow(proposal.id, proposal.currentValue);
        chatStore.queueHarnessSignal(formatRiskChangeAppliedForModel(proposal), sessionId);
    }, []);

    const handleDismissRiskChange = useCallback((proposal: RiskChangeProposal): void => {
        dismissRiskChange(proposal.target, proposal.id);
    }, []);

    const handleRevertRiskChange = useCallback((proposal: RiskChangeProposal, sessionId?: string): void => {
        const window = riskRevertOf(proposal.id);
        if (!window) return;
        const next = { ...getHarnessSettings(), [proposal.target]: window.previousValue } as HarnessSettings;
        saveHarnessSettings(next);
        clearRiskRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatRiskChangeRevertedForModel(proposal), sessionId);
    }, []);

    // ── Commit 4.7's AI-behavior decision cards ──────────────────────────
    // The desk only PROPOSES. These handlers are the sole writers, and they
    // go through the same setters the trader's own Settings screen uses, so
    // a confirmed card and a human choice land in exactly one place.
    const handleConfirmAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        // The tapped card must still BE the pending proposal — a slot is
        // superseded in place and a stale tap must not apply its own change.
        const confirmed = confirmAiSettingChange(proposal.target, proposal.id);
        if (!confirmed) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(proposal.proposedValue);
            setIsHybridIntelligenceEnabled(proposal.proposedValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: proposal.proposedValue });
        }
        markAiSettingRevertWindow(proposal.id, proposal.currentValue, Date.now(), proposal.target);
        chatStore.queueHarnessSignal(formatAiSettingAppliedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    const handleDismissAiSettingChange = useCallback((proposal: AiSettingProposal): void => {
        dismissAiSettingChange(proposal.target, proposal.id);
    }, []);

    const handleRevertAiSettingChange = useCallback((proposal: AiSettingProposal, sessionId?: string): void => {
        const revert = aiSettingRevertOf(proposal.id);
        if (!revert) return;
        if (proposal.target === 'hybridIntelligence') {
            setHybridIntelligenceMirror(revert.previousValue);
            setIsHybridIntelligenceEnabled(revert.previousValue);
        } else {
            saveHarnessSettings({ deskToolsEnabled: revert.previousValue });
        }
        clearAiSettingRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatAiSettingRevertedForModel(proposal), sessionId);
    }, [setIsHybridIntelligenceEnabled]);

    // ── The strategy activation card (the plan's draft/active/retired status) ─
    // The agent PROPOSES (propose_strategy_activation records a card); this is
    // the only place a confirm turns into a write, and it goes through the
    // SAME writer the trader's own Settings screen uses (setStrategyStatus) —
    // the agent never moves a plan's status. A confirmed change keeps the
    // risk card's revert window, and the model learns the decision in thread.
    const handleConfirmStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        // Same id check as the risk card (review finding F3).
        const confirmed = confirmStrategyActivation(proposal.slug, proposal.id);
        if (!confirmed) return;
        // The write is the trader's own path (the journal's notebook write),
        // exactly as Settings → Strategy plans would write it. AWAITED, not
        // fire-and-forget: the applied note and the revert window must
        // describe a write that LANDED — a refusal (no strategies folder, no
        // file) used to tell the model the status moved when it did not,
        // while the trader got only a toast (review finding F4).
        void setStrategyStatus(proposal.slug, proposal.proposedStatus).then(ok => {
            if (ok) {
                markStrategyRevertWindow(proposal.id, proposal.currentStatus);
                chatStore.queueHarnessSignal(formatStrategyActivationAppliedForModel(proposal), sessionId);
            } else {
                // Put the proposal back so the card can be retried, and tell
                // the model the truth — the same posture the approval path
                // takes when its write fails.
                restorePendingStrategyActivation(proposal);
                toast.error('The strategy change did not land', `The notebook refused the write for "${proposal.slug}" — check the strategies folder.`);
                chatStore.queueHarnessSignal(harnessTurn(
                    `[STRATEGY CHANGE FAILED — the app, not the trader] The trader confirmed the ${proposal.action} of plan "${proposal.slug}", but the notebook write was refused — the plan's status is UNCHANGED. Do not treat the plan as ${proposal.proposedStatus}; the trader may retry the card.`,
                ), sessionId);
            }
        });
    }, [toast]);

    const handleDismissStrategyActivation = useCallback((proposal: StrategyActivationProposal): void => {
        dismissStrategyActivation(proposal.slug, proposal.id);
    }, []);

    const handleRevertStrategyActivation = useCallback((proposal: StrategyActivationProposal, sessionId?: string): void => {
        const window = strategyRevertOf(proposal.id);
        if (!window) return;
        void setStrategyStatus(proposal.slug, window.previousStatus as StrategyStatus).then(ok => {
            if (ok) {
                clearStrategyRevertWindow(proposal.id);
                chatStore.queueHarnessSignal(formatStrategyActivationRevertedForModel(proposal, window.previousStatus), sessionId);
            } else {
                toast.error('The strategy revert did not land', `The notebook refused the write for "${proposal.slug}" — the card keeps its revert window.`);
            }
        });
    }, [toast]);

    // ── The session-plan card (Phase 5) ──────────────────────────────────
    // The desk proposes bounds; ONLY this tap persists them. The replaced
    // plan is stamped from the store BEFORE the write, so the 60s revert
    // puts back a fact rather than an assumption.
    const handleConfirmSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const username = activeUsernameRef.current || getActiveUsername();
        const previous = readActiveSessionPlan(username);
        const active = confirmSessionPlan(proposal.id, proposal.dateKey, username);
        if (!active) return;
        markSessionPlanRevertWindow(proposal.id, previous);
        chatStore.queueHarnessSignal(formatSessionPlanAppliedForModel(active), sessionId);
    }, []);

    const handleDismissSessionPlan = useCallback((proposal: SessionPlanProposal): void => {
        dismissSessionPlan(proposal.id, activeUsernameRef.current || getActiveUsername());
    }, []);

    const handleRevertSessionPlan = useCallback((proposal: SessionPlanProposal, sessionId?: string): void => {
        const window = sessionPlanRevertOf(proposal.id);
        if (!window) return;
        const restored = revertSessionPlan(proposal.id, activeUsernameRef.current || getActiveUsername());
        chatStore.queueHarnessSignal(formatSessionPlanRevertedForModel(restored ?? proposal), sessionId);
    }, []);

    // ── The trading-rule card (Phase 5) ──────────────────────────────────
    // Promotion already passed N >= 2 and the anti-hindsight gate at propose
    // time. Confirm starts the TTL from the CURRENT journal count; the desk
    // learns the decision in thread, and Undo removes the rule inside 60s.
    const handleConfirmRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const rule = confirmRuleProposal(
            proposal.id,
            loggedTradesRef.current?.length ?? 0,
            activeUsernameRef.current || getActiveUsername(),
        );
        if (!rule) return;
        markRuleRevertWindow(proposal.id, undefined);
        chatStore.queueHarnessSignal(formatRuleAppliedForModel(rule), sessionId);
    }, []);

    const handleDismissRuleProposal = useCallback((proposal: RuleProposal): void => {
        dismissRuleProposal(proposal.id, activeUsernameRef.current || getActiveUsername());
    }, []);

    const handleRevertRuleProposal = useCallback((proposal: RuleProposal, sessionId?: string): void => {
        const window = ruleProposalRevertOf(proposal.id);
        if (!window) return;
        const restored = revertRuleProposal(proposal.id, activeUsernameRef.current || getActiveUsername());
        if (restored) chatStore.queueHarnessSignal(formatRuleRevertedForModel(restored), sessionId);
    }, []);

    // A rule's trade-TTL is checked against the live journal, so EVERY new log
    // prunes expired rules — no waiting for the next desk turn or a reload.
    useEffect(() => {
        pruneExpiredRules(getActiveUsername(), loggedTrades.length);
    }, [loggedTrades.length]);

    return useMemo<DecisionCardHandlers>(() => ({
        onLogProposedTrade: handleLogProposedTrade,
        onRejectProposedTrade: handleRejectProposedTrade,
        onUndoApproval: handleUndoApproval,
        onConfirmRiskChange: handleConfirmRiskChange,
        onDismissRiskChange: handleDismissRiskChange,
        onRevertRiskChange: handleRevertRiskChange,
        onConfirmAiSettingChange: handleConfirmAiSettingChange,
        onDismissAiSettingChange: handleDismissAiSettingChange,
        onRevertAiSettingChange: handleRevertAiSettingChange,
        onConfirmStrategyActivation: handleConfirmStrategyActivation,
        onDismissStrategyActivation: handleDismissStrategyActivation,
        onRevertStrategyActivation: handleRevertStrategyActivation,
        onConfirmSessionPlan: handleConfirmSessionPlan,
        onDismissSessionPlan: handleDismissSessionPlan,
        onRevertSessionPlan: handleRevertSessionPlan,
        onConfirmRuleProposal: handleConfirmRuleProposal,
        onDismissRuleProposal: handleDismissRuleProposal,
        onRevertRuleProposal: handleRevertRuleProposal,
        onConfirmSettlementCorrection: confirmDockSettlementCorrection,
        onDismissSettlementCorrection: dismissDockSettlementCorrection,
        onVoidSettlementCorrection: voidDockSettlementCorrection,
        onConfirmTradeAction: confirmDockTradeAction,
        onDismissTradeAction: dismissDockTradeAction,
    }), [
        handleLogProposedTrade, handleRejectProposedTrade, handleUndoApproval,
        handleConfirmRiskChange, handleDismissRiskChange, handleRevertRiskChange,
        handleConfirmAiSettingChange, handleDismissAiSettingChange, handleRevertAiSettingChange,
        handleConfirmStrategyActivation, handleDismissStrategyActivation, handleRevertStrategyActivation,
        handleConfirmSessionPlan, handleDismissSessionPlan, handleRevertSessionPlan,
        handleConfirmRuleProposal, handleDismissRuleProposal, handleRevertRuleProposal,
        confirmDockSettlementCorrection, dismissDockSettlementCorrection, voidDockSettlementCorrection,
        confirmDockTradeAction, dismissDockTradeAction,
    ]);
};
