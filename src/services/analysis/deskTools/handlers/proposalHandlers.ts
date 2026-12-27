import type { ReviewQuadrant } from '../../../learning/tradeRules/quadrant';
import { proposeRuleChange } from '../../../learning/tradeRules/ruleProposals';
import { proposeSessionPlan } from '../../../trade/sessionPlan';
import { asString } from '../internal';
import { rejectedResult } from '../toolResults';
import type { DeskToolBody, DeskToolCall, DeskToolHandlers, DeskToolResult } from '../types';

/**
 * Tools that propose a change to the trader. None of them changes anything: each one puts a card in the chat, and the
 * change is only made when the trader confirms the card. The receipts tell the model so.
 */

const listOfText = (value: unknown): string[] => Array.isArray(value) ? value.map(v => String(v)) : [];
const onOff = (value: boolean): string => value ? 'ON' : 'OFF';

/** The parts that change, such as "entry -> 100", without the ones that don't. */
const changes = (parts: Array<[label: string, value: unknown]>): string =>
    parts.filter(([, value]) => value !== undefined).map(([label, value]) => `${label} -> ${String(value)}`).join(', ');

async function proposeTradeChange(call: DeskToolCall, kind: 'update' | 'close'): Promise<DeskToolResult | DeskToolBody> {
    const { checkTradeActionProposal, proposeTradeAction } = await import('../../../trade/tradeActionProposal');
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
    const { planId, entry, stopLoss, takeProfits } = checked.proposal;
    const changed = kind === 'close'
        ? 'close the plan'
        : changes([['entry', entry], ['stopLoss', stopLoss], ['targets', takeProfits?.join('/')]]);
    return {
        content: [
            `${kind === 'close' ? 'CLOSE' : 'LEVEL CHANGE'} PROPOSED for plan ${planId}: ${changed}.`,
            'The trader sees a confirmation card; NOTHING changes until they confirm it. The armed watch and the journal are untouched by this call.',
            'No order was placed and no journal row was written.',
        ].join(' '),
    };
}

export const proposalTools: DeskToolHandlers = {
    async correct_trade_outcome(call, context) {
        const { outcome, pnlAmount, pnlPercent, correctedEntry } = call.arguments;
        if (outcome !== undefined && outcome !== 'WIN' && outcome !== 'LOSS') {
            return rejectedResult(call, 'correct_trade_outcome rejected: outcome must be WIN or LOSS.');
        }
        const { checkSettlementCorrection, proposeSettlementCorrection } = await import('../../../trade/settlementCorrection');
        const checked = checkSettlementCorrection({
            tradeId: asString(call.arguments.tradeId),
            outcome,
            pnlAmount,
            pnlPercent,
            correctedEntry,
            reason: asString(call.arguments.reason),
        });
        if (!checked.ok) return rejectedResult(call, `correct_trade_outcome rejected: ${checked.refused}.`);
        const { proposal } = checked;
        // Confirming a card for a trade that isn't in the journal would do nothing.
        if (!(context.trades ?? []).some(t => t.id === proposal.tradeId)) {
            return rejectedResult(call, `correct_trade_outcome rejected: no journal row "${proposal.tradeId}" exists to correct.`);
        }
        const stored = proposeSettlementCorrection(proposal);
        if (!stored.ok) return rejectedResult(call, `correct_trade_outcome rejected: ${stored.refused}.`);
        const changed = changes([
            ['outcome', proposal.outcome], ['pnlAmount', proposal.pnlAmount], ['pnlPercent', proposal.pnlPercent],
        ]);
        return {
            content: [
                `CORRECTION PROPOSED for row ${proposal.tradeId}: ${changed}.`,
                'The trader sees a confirmation card; NOTHING changes until they confirm it. When they do, the row is written through the journal\'s own correction path (correctedFrom, correctedAt, resolutionSource "correction").',
                'No order was placed and no journal row was written by this call.',
            ].join(' '),
        };
    },

    async update_trade(call) {
        return proposeTradeChange(call, 'update');
    },

    async close_trade(call) {
        return proposeTradeChange(call, 'close');
    },

    async propose_risk_change(call) {
        const { proposeRiskChange } = await import('../../../trade/riskChangeProposal');
        const { isExchangeLimitTarget, loadExchangeLimits } = await import('../../../exchange/exchangeLimits');
        // Load the limits for real orders first, so that the card shows the value that is really set.
        if (isExchangeLimitTarget(call.arguments.target)) await loadExchangeLimits();
        const checked = proposeRiskChange({
            target: call.arguments.target,
            value: call.arguments.value,
            reason: asString(call.arguments.reason),
        });
        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
        const { target, currentValue, proposedValue, direction } = checked.proposal;
        return {
            content: [
                `RISK CHANGE PROPOSED: ${target} ${String(currentValue)} -> ${String(proposedValue)} (${direction}).`,
                'The trader sees a confirmation card; NOTHING changes until they confirm it. Tightening confirms in one tap; loosening asks them to confirm it again.',
                'No setting was written by this call.',
            ].join(' '),
        };
    },

    async propose_ai_setting_change(call, context) {
        const { proposeAiSettingChange, currentHybridIntelligenceEnabled } = await import('../../../trade/aiSettingProposal');
        const target = call.arguments?.target;
        const checked = proposeAiSettingChange({
            target,
            value: call.arguments?.value,
            reason: asString(call.arguments?.reason),
            currentValue: target === 'hybridIntelligence'
                ? (context.hybridIntelligenceEnabled ?? await currentHybridIntelligenceEnabled())
                : undefined,
        });
        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
        const { proposal } = checked;
        return {
            content: [
                `AI SETTING PROPOSED: ${proposal.target} ${onOff(proposal.currentValue)} -> ${onOff(proposal.proposedValue)} (${proposal.direction}).`,
                'The trader sees a confirmation card; NOTHING changes until they confirm it. Turning a capability OFF confirms in one tap; turning it ON asks them to confirm it again.',
                'No setting was written by this call — neither deskToolsEnabled nor hybridIntelligence was touched.',
            ].join(' '),
        };
    },

    async propose_strategy_activation(call) {
        const { proposeStrategyActivation } = await import('../../../trade/strategyActivation');
        const checked = proposeStrategyActivation({
            slug: call.arguments.slug,
            action: call.arguments.action,
            reason: asString(call.arguments.reason),
        });
        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
        const { action, name, slug, currentStatus, proposedStatus } = checked.proposal;
        return {
            content: [
                `STRATEGY ${action.toUpperCase()} PROPOSED: "${name}" (${slug}) ${currentStatus} -> ${proposedStatus}.`,
                'The trader sees a confirmation card; NOTHING changes until they confirm it.',
                'No plan status was written by this call.',
            ].join(' '),
        };
    },

    async propose_session_plan(call) {
        const args = call.arguments ?? {};
        const checked = proposeSessionPlan({
            focusPairs: args.focusPairs,
            sessionBias: args.sessionBias,
            invalidations: args.invalidations,
            maxTrades: args.maxTrades,
            maxLossR: args.maxLossR,
            notes: args.notes,
            dateKey: asString(args.dateKey) || undefined,
            reason: asString(args.reason),
        });
        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}.`);
        const plan = checked.proposal;
        return {
            content: [
                `SESSION PLAN PROPOSED (id ${plan.id}) for ${plan.dateKey}: focus ${plan.focusPairs.join(', ')};`,
                ` bias ${plan.sessionBias}; max ${plan.maxTrades} trades; max loss ${plan.maxLossR}R; invalidations ${plan.invalidations.join(', ')}.`,
                'The trader sees a confirmation card; NOTHING is active until they confirm it. No plan was activated by this call.',
            ].join(''),
        };
    },

    async propose_rule_change(call, context) {
        const args = call.arguments ?? {};
        const tradeIds = listOfText(args.tradeIds);
        // A rule needs real trades behind it, so an id that the model made up can't count.
        const knownIds = new Set((context.trades ?? []).map(t => t.id));
        const unknownId = tradeIds.find(id => !knownIds.has(id));
        if (unknownId) {
            return rejectedResult(call, `${call.name} rejected: trade id "${unknownId}" is not among this turn's ${knownIds.size} journal rows. Call get_trade_log for the real ids.`);
        }
        const quadrants: ReviewQuadrant[] = ['good_call_good_luck', 'good_call_bad_luck', 'bad_call_good_luck', 'bad_call_bad_luck'];
        const checked = proposeRuleChange({
            patternKey: asString(args.patternKey),
            title: asString(args.title) || undefined,
            when: asString(args.when),
            action: asString(args.action),
            direction: args.direction === 'loosen' ? 'loosen' : 'tighten',
            quadrant: quadrants.find(q => q === String(args.quadrant)) ?? 'bad_call_bad_luck',
            knowableAtEntry: listOfText(args.knowableAtEntry),
            visibleOnlyAfterResolution: listOfText(args.visibleOnlyAfterResolution),
            tradeIds,
            reason: asString(args.reason),
            ...(typeof args.ttlDays === 'number' && Number.isFinite(args.ttlDays) ? { ttlDays: args.ttlDays } : {}),
            ...(typeof args.ttlTrades === 'number' && Number.isFinite(args.ttlTrades) ? { ttlTrades: args.ttlTrades } : {}),
        });
        if (!checked.ok) return rejectedResult(call, `${call.name} rejected: ${checked.refused}`);
        const rule = checked.proposal;
        return {
            content: [
                `RULE PROPOSED (id ${rule.id}): when ${rule.when}, do ${rule.action} (${rule.direction}).`,
                `Evidence: n=${rule.tradeIds.length} distinct trades. TTL ${rule.ttlDays}d or ${rule.ttlTrades} trades.`,
                'The trader sees a gated confirmation card; NOTHING is active until they confirm it. No rule was applied by this call.',
            ].join(' '),
        };
    },
};
