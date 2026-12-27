/** Writes a risk change the trader confirmed: in August's settings, or for a cap on an exchange connection in the vault. */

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

/** A setting is saved at once. The vault can refuse. */
const writeLimit = async (target: RiskChangeProposal['target'], value: number | string): Promise<void> => {
    if (isExchangeLimitTarget(target)) await saveExchangeLimit(target, value);
    else saveHarnessSettings({ ...getHarnessSettings(), [target]: value } as HarnessSettings);
};

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const useRiskChangeHandlers = (toast: ReturnType<typeof useToastActions>) => {
    const handleConfirmRiskChange = useCallback(async (proposal: RiskChangeProposal, sessionId?: string): Promise<void> => {
        // An old card, whose proposal was replaced by a newer one.
        if (pendingRiskChange(proposal.target)?.id !== proposal.id) return;
        try {
            await writeLimit(proposal.target, proposal.proposedValue);
        } catch (e) {
            // The card stays open for another try.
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
