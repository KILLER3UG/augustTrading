/** What dropped turns decided, as a short list for the model. */

import { HARNESS_TURN_MARK, harnessTurn } from '../../../utils/harnessMarks';
import type { ChatMessage } from '../GenericProviderService';
import { textOf } from './messageTokens';

/** Tools whose arguments are a decision. Any other call is a look at the market, which can be repeated. */
const DECISION_TOOLS: ReadonlySet<string> = new Set([
    'present_trade', 'emit_signal', 'decline_trade', 'watch_price', 'wake_me', 'cancel_watch',
    'mark_trade_levels', 'standing_trigger', 'background_task', 'paper_order', 'memory_add', 'memory_update',
]);
const DECISION_LINE = 'You called ';
const MAX_LINES = 16;

const oneLine = (text: string, max: number): string => {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const shortValue = (value: unknown): string => {
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (typeof value === 'string') return oneLine(value, 40);
    const isFlatList = Array.isArray(value) && value.every(x => typeof x === 'number' || typeof x === 'string');
    return isFlatList ? value.join('/') : '…';
};

/** As `key=value`, which is shorter than JSON. Numbers stay exact. */
export const compactCallArgs = (raw: string, max = 120): string => {
    let args: unknown;
    try { args = JSON.parse(raw); } catch { return oneLine(raw, max); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return oneLine(raw, max);
    const parts = Object.entries(args)
        .filter(([, value]) => value !== null && value !== '')
        .map(([key, value]) => `${key}=${shortValue(value)}`);
    return oneLine(parts.join(' '), max);
};

const linesOf = ({ role, content, tool_calls: calls = [] }: ChatMessage): string[] => {
    const text = textOf(content).trim();
    if (role === 'user') return text && !textOf(content).startsWith(HARNESS_TURN_MARK) ? [`Trader: "${oneLine(text, 140)}"`] : [];
    if (role !== 'assistant') return [];
    if (calls.length === 0) {
        const [firstSentence] = text.split(/(?<=[.!?])\s/);
        return text ? [`You answered: "${oneLine(firstSentence, 150)}"`] : [];
    }
    return calls
        .filter(call => DECISION_TOOLS.has(call.function?.name ?? ''))
        .map(call => `${DECISION_LINE}${call.function.name} ${compactCallArgs(call.function.arguments ?? '')}`);
};

/** What the trader asked and what August decided or answered, in order. */
export const digestLinesFor = (messages: readonly ChatMessage[]): string[] => messages.flatMap(linesOf);

/** With too many lines the newest decisions stay, then the newest others. They keep the order of the chat. */
export const selectDigestLines = (lines: readonly string[], max = MAX_LINES): string[] => {
    const isDecision = (line: string): boolean => line.startsWith(DECISION_LINE);
    const indices = lines.map((_, i) => i);
    const oldestFirst = [...indices.filter(i => !isDecision(lines[i])), ...indices.filter(i => isDecision(lines[i]))];
    const kept = new Set(oldestFirst.slice(Math.max(0, lines.length - max)));
    return lines.filter((_, i) => kept.has(i));
};

export const droppedTurnDigest = (lines: readonly string[]): string => {
    const shown = selectDigestLines(lines);
    const hidden = lines.length - shown.length;
    return harnessTurn([
        'EARLIER IN THIS CONVERSATION (older turns were dropped to fit the context window; what they decided, oldest first — re-read any level before you rely on it as current):',
        ...(hidden > 0 ? [`(${hidden} earlier item(s) not shown)`] : []),
        ...shown.map(l => `- ${l}`),
    ].join('\n'));
};

export const withDigest = (message: ChatMessage, digest: string): ChatMessage => ({
    ...message,
    content: Array.isArray(message.content)
        ? [{ type: 'text', text: digest }, ...message.content]
        : typeof message.content === 'string' ? `${digest}\n\n${message.content}` : digest,
});
