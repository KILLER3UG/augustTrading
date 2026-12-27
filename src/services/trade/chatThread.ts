/** One conversation, read from its two stores as a single list of rows. */

import { isOldBotCopy } from '../../utils/agentThreads';
import { MessageRole } from '../../types/enums';
import { messageTraceText } from '../../utils/traceText';
import type { Message } from '../../types/message';
import type { ProjectedChatEntry } from './chatSessionTypes';

/** A Chat page message as a dock row, so a conversation opened on the chart keeps its history. */
export const liveEntryFromMessage = (m: Message): ProjectedChatEntry => {
    const trace = messageTraceText(m);
    const at = m.createdAt ? Date.parse(m.createdAt) : NaN;
    // `liveToolEvents` joins its lines with newlines; the dock needs one row per line.
    const liveFeed = Object.values(m.liveToolEvents ?? {})
        .flatMap(feed => feed.split('\n'))
        .filter(line => line.trim().length > 0);
    const trail = m.toolEvents && m.toolEvents.length > 0 ? m.toolEvents : liveFeed;
    return {
        id: m.id,
        role: m.role === MessageRole.USER ? 'user' : 'ai',
        text: m.text || '',
        tools: trail,
        // Without this the dock shows a half-written answer as finished, with no Stop.
        streaming: !!m.isStreaming,
        // The dock fills in the speaker from the chat's own bot.
        speaker: undefined,
        reasoning: trace.length > 0 ? trace : undefined,
        wireAudit: m.wireAudit,
        error: m.error,
        interrupted: m.interrupted,
        actions: m.toolActions,
        // The cards. Without them the trader has nothing to confirm.
        proposal: m.proposal,
        image: m.images?.[0],
        workedMs: typeof m.runStats?.durationMs === 'number' ? m.runStats.durationMs : undefined,
        effort: m.runStats?.effort,
        toolIds: m.toolIds,
        settlementCorrection: m.settlementCorrection,
        tradeAction: m.tradeAction,
        riskChange: m.riskChange,
        aiSettingChange: m.aiSettingChange,
        strategyActivation: m.strategyActivation,
        sessionPlan: m.sessionPlan,
        ruleProposal: m.ruleProposal,
        statsCard: m.statsCard,
        contextDiagnostic: m.contextDiagnostic,
        doctorDiagnostic: m.doctorDiagnostic,
        compactReceipt: m.compactReceipt,
        // Unset, not 0: a time is used to match memories to the answer.
        at: Number.isFinite(at) ? at : undefined,
    };
};

/** Merge a conversation's Chat page messages with the dock's own rows. The only place this is done.
 *
 *  - Messages come first, in order.
 *  - A dock row with the same id replaces the message, because it carries more detail.
 *  - Any other dock row goes after the one before it, by time.
 *
 *  With no `canonical` messages, the dock's rows are the whole conversation. */
export const entriesForSession = (
    local: ProjectedChatEntry[],
    canonical: readonly Message[] | undefined,
): ProjectedChatEntry[] => {
    if (!canonical) return local;
    const rows: ProjectedChatEntry[] = canonical.map(liveEntryFromMessage);
    let next = 0;
    for (const e of local) {
        let at = rows.findIndex(m => m.id === e.id);
        if (at < 0) at = rows.findIndex(m => isOldBotCopy(m, e));
        if (at >= 0) rows[at] = e;
        else {
            for (at = next; at < rows.length && (rows[at].at ?? 0) <= (e.at ?? Infinity);) at += 1;
            rows.splice(at, 0, e);
        }
        next = at + 1;
    }
    return rows;
};
