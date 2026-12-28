/** A plain answer from a model, without tools. */

import { CASUAL_CHAT_SYSTEM_PROMPT } from '../../constants/prompts/chatPrompts';
import { MessageRole, type Message } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import { sanitizeAIResponseLight } from '../../utils/sanitizers';
import { createThinkingStreamGate, extractAndStripThinkBlocks } from '../../utils/thinkingSplit';
import { sendChatRequest, streamChatRequest, type ChatMessage } from './GenericProviderService';
import { effortForTask, resolveComposerEffort, type ReasoningEffort } from './reasoningControls';
import { TASK_BUDGETS } from './taskBudgets';

const ROLES: Record<MessageRole, ChatMessage['role']> = {
    [MessageRole.USER]: 'user',
    [MessageRole.AI]: 'assistant',
    [MessageRole.SYSTEM]: 'system',
};

/** Callers may give the current message as the last one of `history`. It is sent once. */
const toChatMessages = (prompt: string, history: Message[], system?: string): ChatMessage[] => {
    const messages: ChatMessage[] = [
        { role: 'system', content: system || CASUAL_CHAT_SYSTEM_PROMPT },
        ...history.map(m => ({ role: ROLES[m.role] ?? 'user', content: m.text })),
    ];
    return messages[messages.length - 1].content === prompt ? messages : [...messages, { role: 'user', content: prompt }];
};

/** A model can use up all its tokens on thinking and write no answer. Then the message says so. */
const whenEmpty = (reasoningSeen: boolean): string =>
    reasoningSeen
        ? '(The model spent its entire reply budget on hidden reasoning and never produced an answer — pick a lighter-thinking model or raise the chat budget.)'
        : 'I am sorry, I could not generate a response.';

/** Remembers whether the model was thinking, and passes the thinking on. */
const createReasoningLog = (onReasoning?: (text: string) => void) => {
    let seen = false;
    return {
        seen: () => seen,
        note: (text: string): void => {
            if (text.trim()) seen = true;
            onReasoning?.(text);
        },
    };
};

type ReasoningLog = ReturnType<typeof createReasoningLog>;

/** Some models write their thinking into the answer. It goes to the thinking row, and the markdown stays. */
const finish = (text: string, reasoning: ReasoningLog): string => {
    const { visible, leaked } = extractAndStripThinkBlocks(text);
    if (leaked.trim()) reasoning.note(leaked);
    return sanitizeAIResponseLight(visible || whenEmpty(reasoning.seen()));
};

/** One question, one answer. */
export const askModel = async (config: ProviderConfig, prompt: string, system: string): Promise<string> => {
    const reasoning = createReasoningLog();
    const answer = await sendChatRequest(config, toChatMessages(prompt, [], system), {
        maxTokens: TASK_BUDGETS.chat,
        onReasoning: reasoning.note,
        reasoningEffort: effortForTask('chat'),
    });
    return finish(answer || '', reasoning);
};

interface StreamedAnswerOptions {
    signal?: AbortSignal;
    /** Without it the usual thinking level of a chat applies. */
    effort?: ReasoningEffort;
    onReasoning?: (delta: string) => void;
    onText?: (delta: string) => void;
    /** What `onText` sent so far was thinking and not the answer. */
    onReset?: () => void;
}

/** An answer in a chat, passed on while it comes in. */
export const streamChatAnswer = async (
    config: ProviderConfig,
    prompt: string,
    history: Message[],
    system: string,
    { signal, effort, onReasoning, onText, onReset }: StreamedAnswerOptions = {},
): Promise<string> => {
    const messages = toChatMessages(prompt, history, system);
    const reasoning = createReasoningLog(onReasoning);
    let answer = '';

    const add = (text: string): void => {
        if (!text) return;
        answer += text;
        onText?.(text);
    };
    /** The thinking had no opening mark, so everything until its end looked like the answer. */
    const answerWasThinking = (): void => {
        if (!answer) return;
        reasoning.note(answer);
        answer = '';
        onReset?.();
    };
    const stream = async (maxTokens: number): Promise<void> => {
        const gate = createThinkingStreamGate();
        const chunks = streamChatRequest(config, messages, {
            maxTokens,
            signal,
            reasoningEffort: resolveComposerEffort(effort),
            onReasoning: reasoning.note,
            onOrphanThinkClose: answerWasThinking,
            // Not through the log: a note from August doesn't mean that the model was thinking.
            onContextCompact: line => onReasoning?.(`\n${line}\n`),
        });
        for await (const chunk of chunks) {
            if (!chunk) continue;
            const { orphanClose, thinking, visible } = gate.push(chunk);
            if (orphanClose) answerWasThinking();
            if (thinking) reasoning.note(thinking);
            add(visible);
        }
        const rest = gate.flush();
        if (rest.thinking) reasoning.note(rest.thinking);
        add(rest.visible);
    };

    await stream(TASK_BUDGETS.chat);
    if (!answer.trim() && reasoning.seen() && !signal?.aborted) {
        console.warn('[streamChatAnswer] All tokens went into thinking. One more try with twice the limit.');
        await stream(TASK_BUDGETS.chat * 2);
    }
    return finish(answer, reasoning);
};
