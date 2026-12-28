import { harnessTurn } from '../../../../utils/harnessMarks';
import type { ChatMessage, ChatTurnResult } from '../../../providers/GenericProviderService';
import { pruneHistoryImages } from '../../../providers/shortenChat/historyImages';
import { stepEffortDown, type ReasoningEffort } from '../../../providers/reasoningControls';
import { looksTruncatedToolCall, malformedToolCallReason } from '../parsers';
import { classifyStepRecovery } from '../stepRecoveryCore';
import { DESK_ROUND_MAX_TOKENS } from '../turnBudget';

/** The second try after an empty answer turns thinking and tools off. A third would only repeat it. */
const MAX_EMPTY_REPAIRS = 2;

/** The answer hit the token limit, or stopped inside a code block. */
export const isCutOff = (turn: ChatTurnResult, text: string): boolean =>
    turn.truncated || (turn.finishReason === 'stop' && (text.match(/```/g) ?? []).length % 2 === 1);

interface Hooks {
    reasoningEffort?: ReasoningEffort;
    onToolEvent?: (line: string) => void;
    onStreamReset?: () => void;
}

/**
 * Asks a model again when a round failed: a broken tool call, no answer at all, an answer cut off, or a request that the
 * provider refused. Each repair has its own limit, so that a turn always ends. The changed settings stay for the whole turn.
 */
export function createRepairs({ reasoningEffort, onToolEvent, onStreamReset }: Hooks) {
    let effort: ReasoningEffort | undefined;
    let maxTokens: number | undefined;
    let answerOnly = false;
    let used = false;
    let emptyRepairs = 0;
    let continued = false;
    let firstPart: { text: string; round: number } | null = null;
    let trimmedImages = false;
    let droppedThinking = false;

    const repairBrokenCall = (text: string, problem: string): ChatMessage[] => {
        // A call that was cut off has to get shorter. Asking for the same call would be cut off again.
        const cutOff = looksTruncatedToolCall(text);
        onToolEvent?.(cutOff
            ? 'tool syntax · cut off mid-call — asking for a shorter one'
            : 'tool syntax · malformed call — self-healing');
        onStreamReset?.();
        return [
            { role: 'assistant', content: text.slice(0, 2000) },
            {
                role: 'user',
                content: harnessTurn(cutOff
                    ? 'TOOL CALL INCOMPLETE - your last message was CUT OFF part-way through, so nothing ran. '
                        + 'Make it fit: one tool, the fewest arguments, no prose. Emit EXACTLY:\n'
                        + '<tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>\n'
                        + 'If the call will not fit, answer from what you already have and name what you did not look up.'
                    : 'TOOL CALL ERROR - your last message was not a valid tool call: you emitted '
                        + `${problem}.\n`
                        + 'Emit EXACTLY:\n'
                        + '<tool_call name="TOOL_NAME">{"arg":"value"}</tool_call>\n'
                        + 'One JSON object (real quotes), one block per tool, closed with </tool_call>. '
                        + 'Re-emit your tool call(s) now - no prose, and never invent tool results.'),
            },
        ];
    };

    const repairEmptyAnswer = (roundMaxTokens: number): ChatMessage[] => {
        emptyRepairs += 1;
        onStreamReset?.();
        if (emptyRepairs === 1) {
            // Thinking and the answer share the token limit, so give more room as well as less thinking.
            effort = stepEffortDown(reasoningEffort ?? 'high');
            maxTokens = Math.max(roundMaxTokens * 2, DESK_ROUND_MAX_TOKENS);
            return [{
                role: 'user',
                content: harnessTurn(
                    'YOUR LAST MESSAGE WAS CUT OFF before you finished thinking, so nothing arrived. '
                    + 'Do not re-reason from the start. Emit ONE tool call with the fewest arguments, '
                    + 'or write the reply you already have and say what you did not look up.',
                ),
            }];
        }
        effort = 'off';
        answerOnly = true;
        return [{
            role: 'user',
            content: harnessTurn(
                'Two attempts produced no visible answer. Answer IN WORDS now, without thinking and '
                + 'without calling a tool. If the data you need is missing, say which fact is missing '
                + 'and answer with what you do have.',
            ),
        }];
    };

    const askForTheRest = (text: string, round: number, roundMaxTokens: number): ChatMessage[] => {
        continued = true;
        firstPart = { text, round };
        maxTokens = Math.max(maxTokens ?? 0, roundMaxTokens * 2);
        // The shown text stays, and the rest is added to it.
        return [
            { role: 'assistant', content: text },
            {
                role: 'user',
                content: harnessTurn(
                    'YOUR LAST MESSAGE WAS CUT OFF at the token ceiling mid-sentence. '
                    + 'Continue it from exactly where it stopped — do not restate what is already there, '
                    + 'do not start over, and do not re-run a lookup you already made. Finish the answer.',
                ),
            },
        ];
    };

    return {
        /** What the next request has to change. */
        get overrides() { return { effort, maxTokens, answerOnly }; },
        /** A repair was needed in this turn. */
        get used() { return used; },

        /** After a refused request. True when the round should be tried again. Changes `messages` to fit. */
        afterError(error: unknown, messages: ChatMessage[]): boolean {
            const problem = classifyStepRecovery(error);
            if (problem === 'trim_media' && !trimmedImages) {
                trimmedImages = true;
                messages.splice(0, messages.length, ...pruneHistoryImages(messages, 0).messages);
                onToolEvent?.('desk recovery · request payload too large — trimmed prior chart images and retrying');
                onStreamReset?.();
                return true;
            }
            if (problem === 'require_signature' && !droppedThinking) {
                droppedThinking = true;
                effort = 'off';
                onToolEvent?.('desk recovery · route rejected unsigned thinking — retrying without thinking block');
                onStreamReset?.();
                return true;
            }
            return false;
        },

        /** Puts the first part back in front of an answer that was finished in this round. */
        wholeText(text: string, round: number): string {
            const start = firstPart;
            firstPart = null;
            return start && text && round === start.round + 1 ? start.text + text : text;
        },

        /** After a round without a tool call: the messages to ask again with, or null when `text` is the answer. */
        afterAnswer(turn: ChatTurnResult, text: string, round: number, roundMaxTokens: number): ChatMessage[] | null {
            const ask = (messages: ChatMessage[]): ChatMessage[] => { used = true; return messages; };
            const problem = malformedToolCallReason(text);
            if (problem) return ask(repairBrokenCall(text, problem));
            // An empty answer also comes from a provider that sends no stop signal, or sends everything as thinking.
            const empty = !text.trim() && (
                turn.truncated
                || turn.finishReason === 'unknown'
                || (!!(turn.reasoning ?? '').trim() && turn.finishReason === 'stop')
            );
            if (empty && emptyRepairs < MAX_EMPTY_REPAIRS) return ask(repairEmptyAnswer(roundMaxTokens));
            if (text.trim() && isCutOff(turn, text) && !continued) return ask(askForTheRest(text, round, roundMaxTokens));
            return null;
        },
    };
}
