/**
 * useRiskChangeHandlers — the risk card's three verbs, and the only place a
 * confirmed risk change is written. Extracted from useDecisionCardHandlers.
 *
 * The agent PROPOSES (propose_risk_change records a card); a harness limit is
 * written through the SAME settings writer the trader's own Settings screen
 * uses, and a cap on a real exchange connection through the vault. The
 * asymmetry lives on the card (one tap to tighten, an explicit second tap to
 * loosen); a confirmed change keeps a revert window, and the model learns both
 * directions in the thread.
 */
import { useCallback } from 'react';
import {
    confirmRiskChange, dismissRiskChange, markRiskRevertWindow, pendingRiskChange, riskRevertOf,
    clearRiskRevertWindow, formatRiskChangeAppliedForModel, formatRiskChangeRevertedForModel,
    type RiskChangeProposal,
} from '../services/trade/riskChangeProposal';
import { isExchangeLimitTarget, saveExchangeLimit } from '../services/exchange/exchangeLimits';
import * as chatStore from '../services/trade/chatStore';
import { getHarnessSettings, saveHarnessSettings, type HarnessSettings } from '../utils/harnessSettings';
import type { useToastActions } from '../components/shared/Toast';

/** Write one limit. A harness setting lands at once; the vault answers later. */
const writeLimit = async (target: RiskChangeProposal['target'], value: number | string): Promise<void> => {
    if (isExchangeLimitTarget(target)) await saveExchangeLimit(target, value);
    else saveHarnessSettings({ ...getHarnessSettings(), [target]: value } as HarnessSettings);
};

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const useRiskChangeHandlers = (toast: ReturnType<typeof useToastActions>) => {
    const handleConfirmRiskChange = useCallback(async (proposal: RiskChangeProposal, sessionId?: string): Promise<void> => {
        // The tapped card's id must still BE the pending proposal: a slot is
        // superseded in place, and resolving by target alone let a stale
        // card's tap apply its own change while marking the newer proposal
        // confirmed (review finding F3).
        if (pendingRiskChange(proposal.target)?.id !== proposal.id) return;
        try {
            await writeLimit(proposal.target, proposal.proposedValue);
        } catch (e) {
            // Nothing is decided: the card stays open for another try, and
            // never says "applied" over a limit that did not move.
            toast.error('The limit did not change', why(e));
            return;
        }
        confirmRiskChange(proposal.target, proposal.id);
        markRiskRevertWindow(proposal.id, proposal.currentValue);
        chatStore.queueHarnessSignal(formatRiskChangeAppliedForModel(proposal), sessionId);
    }, [toast]);

    const handleDismissRiskChange = useCallback((proposal: RiskChangeProposal): void => {
        dismissRiskChange(proposal.target, proposal.id);
    }, []);

    const handleRevertRiskChange = useCallback(async (proposal: RiskChangeProposal, sessionId?: string): Promise<void> => {
        const window = riskRevertOf(proposal.id);
        if (!window) return;
        try {
            await writeLimit(proposal.target, window.previousValue);
        } catch (e) {
            toast.error('The limit was not put back', why(e));
            return;
        }
        clearRiskRevertWindow(proposal.id);
        chatStore.queueHarnessSignal(formatRiskChangeRevertedForModel(proposal), sessionId);
    }, [toast]);

    return { handleConfirmRiskChange, handleDismissRiskChange, handleRevertRiskChange };
};
