/** Tools whose result becomes a card on this row. */

import type { DeskToolResult } from '../../analysis/DeskToolsService';
import * as chatStore from '../chatStore';
import { pendingSessionPlan } from '../sessionPlan';
import { pendingRuleProposal } from '../../learning/tradeRules/ruleProposals';
import type { LiveEntry } from '../chatStore';
import type { PanelTurnContext } from '../panelToolExecutor';
import type { PanelToolRun } from './run';

/** Put a card on the row this turn is writing. */
const patchRow = (turn: PanelTurnContext, patch: Partial<LiveEntry>): void => {
    chatStore.mutate(turn.sid, s => ({
        ...s,
        entries: s.entries.map(en => (en.id === turn.entryId ? { ...en, ...patch } : en)),
    }));
};

/** Run a tool that proposes a change and show its confirm card. */
export const runProposalTool = async (run: PanelToolRun): Promise<DeskToolResult> => {
    const { call, name, args, turn, deps } = run;
    const { trades, allowedTools } = deps;
    // The executor only records the proposal. Nothing changes until the trader confirms the card.
    const { executeDeskTool } = await import('../../analysis/DeskToolsService');
    const result = await executeDeskTool(call, {
        defaultSymbol: turn.symbol ?? null,
        allowedTools,
        trades,
    });
    if (result.ok && turn.entryId) {
        if (name === 'correct_trade_outcome') {
            const { pendingSettlementCorrection } = await import('../settlementCorrection');
            // The store trims ids, so trim here too or the proposal is not found.
            const tradeId = typeof call.arguments?.tradeId === 'string' ? call.arguments.tradeId.trim() : '';
            const proposal = pendingSettlementCorrection(tradeId);
            if (proposal) patchRow(turn, { settlementCorrection: proposal });
        } else if (name === 'propose_risk_change') {
            const { pendingRiskChange } = await import('../riskChangeProposal');
            const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
            const proposal = pendingRiskChange(target as never);
            if (proposal) patchRow(turn, { riskChange: proposal });
        } else if (name === 'propose_ai_setting_change' || (name === 'propose_self_change' && call.arguments?.kind === 'setting')) {
            const { pendingAiSettingChange } = await import('../aiSettingProposal');
            const target = typeof call.arguments?.target === 'string' ? call.arguments.target : '';
            const proposal = pendingAiSettingChange(target as never);
            if (proposal) patchRow(turn, { aiSettingChange: proposal });
        } else if (name === 'propose_session_plan') {
            const proposal = pendingSessionPlan();
            if (proposal) patchRow(turn, { sessionPlan: proposal });
        } else if (name === 'propose_rule_change') {
            // Look up the pattern just proposed. Without the key this returns the oldest pending rule.
            const key = typeof args.patternKey === 'string' ? args.patternKey : undefined;
            const proposal = pendingRuleProposal(key);
            if (proposal) patchRow(turn, { ruleProposal: proposal });
        } else if (name === 'propose_strategy_activation') {
            const { pendingStrategyActivation } = await import('../strategyActivation');
            const slug = typeof call.arguments?.slug === 'string' ? call.arguments.slug : '';
            const proposal = pendingStrategyActivation(slug.trim());
            if (proposal) patchRow(turn, { strategyActivation: proposal });
        } else {
            const { pendingTradeAction } = await import('../tradeActionProposal');
            const planId = typeof call.arguments?.planId === 'string' ? call.arguments.planId.trim() : '';
            const proposal = pendingTradeAction(planId);
            if (proposal) patchRow(turn, { tradeAction: proposal });
        }
    }
    return result;
};

/** Run a read of the trader's results and show it as a card, so the model does not retype the numbers. */
export const runStatsTool = async (run: PanelToolRun): Promise<DeskToolResult> => {
    const { call, name, turn, deps } = run;
    const { trades, allowedTools } = deps;
    const { executeDeskTool } = await import('../../analysis/DeskToolsService');
    const result = await executeDeskTool(call, {
        defaultSymbol: turn.symbol ?? null,
        allowedTools,
        trades,
    });
    if (result.ok && turn.entryId) {
        const { statsCardFromReceipt } = await import('../statsCard');
        const card = statsCardFromReceipt(name, result.content);
        if (card.ok) patchRow(turn, { statsCard: card.snapshot });
    }
    return result;
};
