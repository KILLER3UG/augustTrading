/** The chat message that an answer is written in: empty at first, then filling up, then finished. */

import { parseDmMarkers } from '../../services/agents/botMailbox';
import { MessageRole, type Message } from '../../types';
import { stripLeakedScratchpad } from '../../utils/thinkingSplit';
import { estimateCostUsd } from '../../utils/tokenUsage';
import type { DeskContext } from './deskContext';
import type { Answerer } from './sendTypes';
import type { Answer } from './streamAnswer';

export const modelsUsed = ({ config, model }: Answerer): Record<string, string> => ({ [config.id]: model });

export const emptyAnswerRow = (id: string, answerer: Answerer): Message => ({
    id,
    role: MessageRole.AI,
    text: '',
    createdAt: new Date().toISOString(),
    modelsUsed: modelsUsed(answerer),
    isStreaming: true,
});

/** Some providers send the thinking as part of the answer. It moves to the thinking row while it comes in. */
export const withStreamedText = (row: Message, answerer: Answerer, text: string, thinking: string): Message => {
    const { visible, leaked } = stripLeakedScratchpad(text);
    const allThinking = [thinking, leaked].filter(Boolean).join('\n\n');
    return {
        ...row,
        text: visible,
        isStreaming: true,
        thoughtProcesses: allThinking ? { [answerer.config.id]: allThinking } : row.thoughtProcesses,
    };
};

const runStatsOf = (row: Message, answerer: Answerer, turn: NonNullable<Answer['turn']>, startedAt: number, context: DeskContext) => ({
    runId: `desk-${row.id}`,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(startedAt + turn.workedMs).toISOString(),
    durationMs: turn.workedMs,
    // The step that was really sent.
    effort: turn.effort,
    promptTokens: turn.usage.promptTokens,
    completionTokens: turn.usage.completionTokens,
    analystCount: 1,
    costUsd: estimateCostUsd(turn.usage, answerer.config),
    memoryRecipe: context.memoryRecipe,
});

export const finishedRow = (row: Message, answerer: Answerer, answer: Answer, startedAt: number, context: DeskContext): Message => {
    const { turn, thinking } = answer;
    // Marks for other bots are not for the reader. The mailbox gets the text with them.
    const text = parseDmMarkers(answer.text).clean.trim();
    const finished: Message = {
        ...row,
        // Stop leaves the part that was there.
        text: turn?.interrupted ? row.text || text : text,
        isStreaming: false,
        modelsUsed: modelsUsed(answerer),
        thoughtProcesses: thinking ? { [answerer.config.id]: thinking } : undefined,
    };
    if (!turn) return finished;
    if (!turn.interrupted) finished.runStats = runStatsOf(row, answerer, turn, startedAt, context);
    if (turn.notice) {
        const desk = [row.liveToolEvents?.desk, turn.notice].filter(Boolean).join('\n');
        finished.liveToolEvents = { ...row.liveToolEvents, desk };
    }
    // What was really sent, to explain why there is no thinking to see.
    if (turn.wireAudit?.length) finished.wireAudit = turn.wireAudit;
    return finished;
};
