/** Cuts a chat down to a number of tokens, oldest first. */

import { HARNESS_TURN_MARK } from '../../../utils/harnessMarks';
import { estimateTokens } from '../../../utils/tokenEstimate';
import type { ChatMessage } from '../GenericProviderService';
import { digestLinesFor, droppedTurnDigest, withDigest } from './droppedTurns';
import { pruneHistoryImages } from './historyImages';
import { estimateMessagesTokens, IMAGE_TOKENS, textOf } from './messageTokens';
import { compactNotice, type CompactAction } from './notice';
import { shortenedText } from './shortenedText';

/** A tool result longer than this is always shortened once it is old, even when there is room. */
export const LONG_RESULT_CHARS = 2_000;
const LONG_RESULT_KEPT_CHARS = 700;
/** When there is no room, texts from this length on are shortened further. */
const SHORTEN_FROM_CHARS = 1_200;
const RESULT_KEPT_CHARS = 400;
const ANSWER_KEPT_CHARS = 600;

export interface ShortenLimits {
    maxTokens: number;
    /** This many messages at the end are never touched. */
    keepLast: number;
    /** Nor are messages from this place on. `Infinity` allows all. */
    protectFrom: number;
    maxImages: number;
    /** Keep a list of what dropped turns decided. */
    digest: boolean;
}

export interface CompactResult {
    messages: ChatMessage[];
    beforeTokens: number;
    afterTokens: number;
    changed: boolean;
    actions: CompactAction[];
    /** Long old tool results that were shortened although there was room, and the characters saved. */
    microCompactChars: number;
    microCompactCount: number;
    /** More than 0 means that the request can't be made to fit. The caller must tell the trader and not send it. */
    stillOver: number;
    /** One line for the trader about what was cut. */
    notice: string;
}

/** August writes some messages in the user's role, because most providers allow no system message in the middle. */
const isByTrader = ({ role, content }: ChatMessage): boolean =>
    role === 'user' && !(typeof content === 'string' && content.includes(HARNESS_TURN_MARK));

/**
 * The newest message by the trader. Everything after it belongs to the current turn, and its results are still needed.
 * 0 without one.
 */
export const activeTurnStartIndex = (messages: readonly ChatMessage[]): number =>
    Math.max(0, messages.map(isByTrader).lastIndexOf(true));

/**
 * How many messages from `start` on belong together. An answer, its tool calls and their results do: providers refuse
 * one without the other.
 */
const groupLength = (messages: readonly ChatMessage[], start: number): number => {
    let end = start + 1;
    while (messages[end]?.role === 'tool' && messages[start].role !== 'tool') end += 1;
    return end - start;
};

export const shorten = (original: readonly ChatMessage[], limits: ShortenLimits): CompactResult => {
    const pruned = pruneHistoryImages(original, limits.maxImages);
    const { messages } = pruned;
    const actions: CompactAction[] = pruned.prunedMessageIndices
        .map(index => ({ kind: 'image-prune', index, kept: 0, total: IMAGE_TOKENS }));

    const tokens = messages.map(m => estimateMessagesTokens([m]));
    let total = tokens.reduce((a, b) => a + b, 0);
    const replace = (index: number, message: ChatMessage): void => {
        messages[index] = message;
        const now = estimateMessagesTokens([message]);
        total += now - tokens[index];
        tokens[index] = now;
    };
    let { protectFrom } = limits;
    const mayTouch = (index: number): boolean => index < messages.length - limits.keepLast && index < protectFrom;
    /** Returns the characters saved, 0 when it isn't worth it. */
    const shortenAt = (index: number, keep: number): number => {
        const message = messages[index];
        const text = textOf(message.content);
        if (text.length - keep < 400) return 0;
        const isResult = message.role === 'tool';
        const label = isResult ? message.name || 'tool result' : 'earlier reply';
        replace(index, { ...message, content: shortenedText(label, text, keep) });
        actions.push({
            kind: isResult ? 'tool-payload' : 'assistant-text',
            index,
            ...(isResult && message.name ? { name: message.name } : {}),
            kept: keep,
            total: text.length,
        });
        return text.length - keep;
    };
    const indicesOf = (wanted: (message: ChatMessage) => boolean, minChars: number): number[] => messages.flatMap((message, i) =>
        (mayTouch(i) && wanted(message) && textOf(message.content).length >= minChars ? [i] : []));
    const isResult = ({ role }: ChatMessage): boolean => role === 'tool';
    const isAnswer = ({ role, tool_calls: calls }: ChatMessage): boolean => role === 'assistant' && !calls?.length;

    const saved = indicesOf(isResult, LONG_RESULT_CHARS + 1).map(i => shortenAt(i, LONG_RESULT_KEPT_CHARS));

    // Tool results before answers, because they are longer and matter less.
    for (const [wanted, keep] of [[isResult, RESULT_KEPT_CHARS], [isAnswer, ANSWER_KEPT_CHARS]] as const) {
        for (const i of indicesOf(wanted, SHORTEN_FROM_CHARS)) {
            if (total > limits.maxTokens) shortenAt(i, keep);
        }
    }

    // Last, whole groups. The newest user message always stays: in a turn with many tools it lies far back.
    const decided: string[] = [];
    const digestTokens = (): number => (decided.length > 0 ? estimateTokens(droppedTurnDigest(decided)) + 2 : 0);
    while (total + digestTokens() > limits.maxTokens) {
        const newestUser = messages.map(m => m.role).lastIndexOf('user');
        let start = 0;
        while (start < messages.length && (messages[start].role === 'system' || start === newestUser)) {
            start += groupLength(messages, start);
        }
        if (start >= messages.length || !mayTouch(start)) break;
        const count = groupLength(messages, start);
        const dropped = messages.splice(start, count);
        const droppedTokens = tokens.splice(start, count).reduce((a, b) => a + b, 0);
        total -= droppedTokens;
        // The current turn has moved up with the rest.
        protectFrom -= count;
        const toolNames = dropped.filter(m => m.role === 'tool' && m.name).map(m => m.name!);
        actions.push({
            kind: 'turn-drop', index: start, ...(toolNames.length === 1 ? { name: toolNames[0] } : {}), kept: 0, total: droppedTokens,
        });
        if (limits.digest) decided.push(...digestLinesFor(dropped));
    }
    const firstUser = messages.findIndex(m => m.role === 'user');
    if (decided.length > 0 && firstUser !== -1) replace(firstUser, withDigest(messages[firstUser], droppedTurnDigest(decided)));

    const beforeTokens = estimateMessagesTokens(original);
    return {
        messages,
        beforeTokens,
        afterTokens: total,
        changed: total !== beforeTokens,
        actions,
        microCompactChars: saved.reduce((a, b) => a + b, 0),
        microCompactCount: saved.length,
        stillOver: Math.max(0, total - limits.maxTokens),
        notice: compactNotice(actions, beforeTokens, total, limits.maxTokens),
    };
};
