/**
 * Copies the dock's running answer into the conversation, so that the Chat page shows it while it is written. The dock
 * keeps its own, richer row; both have the same id, so they are one row.
 * - It uses a timer, never requestAnimationFrame, which stops in a hidden tab.
 * - `stop()` always writes once more. Otherwise a failed or stopped turn would look as if it were still running.
 * - It writes only its own row. A retry has a new id and its own mirror.
 */

import * as chatStore from './chatStore';
import type { LiveEntry } from './chatStore';
import type { ReasoningEffort } from '../../types/provider';

/** One row of a desk turn on its way to the conversation. The id must be the dock entry's. */
export interface SoloTurnRow {
    id: string;
    role: 'user' | 'ai';
    text: string;
    /** Still running. The last write sets it to false. */
    streaming?: boolean;
    /** The chain-of-thought as it streams, so the Thinking row is live too. */
    reasoning?: string;
    /** The tool trail, one line per entry, in call order. */
    tools?: string[];
    /** One payload id per line of `tools`, so a row opens onto real output. */
    toolIds?: string[];
    /** The turn failed, and this is the real reason — a row of its own. */
    error?: string;
    workedMs?: number;
    effort?: ReasoningEffort;
    /** The provider's id. The thinking goes under it, where the Chat page writes it too. */
    speakerKey?: string;
    /** When the turn was sent. The copy starts a few seconds later, and the clock would otherwise show too little. */
    at?: number;
    /** The decision cards and numbers of this entry, so that an open card is still there after a reload. */
    cards?: {
        proposal?: import('./proposedTrade').TradeProposal;
        settlementCorrection?: import('./settlementCorrection').SettlementCorrectionProposal;
        tradeAction?: import('./tradeActionProposal').TradeActionProposal;
        riskChange?: import('./riskChangeProposal').RiskChangeProposal;
        aiSettingChange?: import('./aiSettingProposal').AiSettingProposal;
        strategyActivation?: import('./strategyActivation').StrategyActivationProposal;
        sessionPlan?: import('./sessionPlan').SessionPlanProposal;
        ruleProposal?: import('../learning/tradeRules/ruleProposals').RuleProposal;
        statsCard?: import('./statsCard').StatsCardSnapshot;
    };
}

type SoloTurnCommit = (row: SoloTurnRow, conversationId: string) => void;

/** At most one write per 30 ms. */
const MIRROR_INTERVAL_MS = 30;

interface EntryMirror {
    /** Commit whatever the entry holds NOW and unsubscribe. Idempotent. */
    stop(): void;
}

/**
 * Starts copying one dock entry. It listens to the store instead of being called where the turn writes, because those
 * places run inside a store update.
 */
export const startEntryMirror = (opts: {
    sid: string;
    entryId: string;
    conversationId: string;
    speakerKey?: string;
    commit: SoloTurnCommit;
}): EntryMirror => {
    const { sid, entryId, conversationId, commit } = opts;
    let stopped = false;
    let timer = 0;
    // The store reports changes of every session. Without a change to this row, nothing is written.
    let last = '';
    const readEntry = (): LiveEntry | undefined => {
        const session = chatStore.getSnapshot().sessions.find(s => s.id === sid);
        return session?.entries.find(e => e.id === entryId);
    };

    const write = (e: LiveEntry | undefined): void => {
        if (!e) return;
        const row: SoloTurnRow = {
            id: e.id,
            role: 'ai',
            text: e.text ?? '',
            streaming: !!e.streaming,
            ...(typeof e.at === 'number' ? { at: e.at } : {}),
            ...(e.reasoning ? { reasoning: e.reasoning } : {}),
            ...(e.tools?.length ? { tools: e.tools } : {}),
            ...(e.toolIds?.length ? { toolIds: e.toolIds } : {}),
            ...(e.error ? { error: e.error } : {}),
            ...(typeof e.workedMs === 'number' ? { workedMs: e.workedMs } : {}),
            ...(e.effort ? { effort: e.effort } : {}),
            ...(opts.speakerKey ? { speakerKey: opts.speakerKey } : {}),
            ...((e.proposal || e.settlementCorrection || e.tradeAction || e.riskChange || e.aiSettingChange || e.strategyActivation || e.sessionPlan || e.ruleProposal || e.statsCard)
                ? {
                    cards: {
                        ...(e.proposal ? { proposal: e.proposal } : {}),
                        ...(e.settlementCorrection ? { settlementCorrection: e.settlementCorrection } : {}),
                        ...(e.tradeAction ? { tradeAction: e.tradeAction } : {}),
                        ...(e.riskChange ? { riskChange: e.riskChange } : {}),
                        ...(e.aiSettingChange ? { aiSettingChange: e.aiSettingChange } : {}),
                        ...(e.strategyActivation ? { strategyActivation: e.strategyActivation } : {}),
                        ...(e.sessionPlan ? { sessionPlan: e.sessionPlan } : {}),
                        ...(e.ruleProposal ? { ruleProposal: e.ruleProposal } : {}),
                        ...(e.statsCard ? { statsCard: e.statsCard } : {}),
                    },
                }
                : {}),
        };
        const signature = JSON.stringify(row);
        if (signature === last) return;
        last = signature;
        commit(row, conversationId);
    };

    const schedule = (): void => {
        if (stopped || timer) return;
        timer = window.setTimeout(() => {
            timer = 0;
            write(readEntry());
        }, MIRROR_INTERVAL_MS);
    };

    // Once right away, so that the running row shows without delay.
    write(readEntry());
    const unsubscribe = chatStore.subscribe(schedule);

    return {
        stop(): void {
            if (stopped) return;
            stopped = true;
            unsubscribe();
            if (timer) {
                window.clearTimeout(timer);
                timer = 0;
            }
            // The end of the turn: nothing else would write it.
            write(readEntry());
        },
    };
};
