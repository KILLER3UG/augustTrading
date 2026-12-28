import { notify } from '../../services/infrastructure/notify';
import type { HybridDataPacket } from '../../services/analysis/hybridPacket/types';
import type { LoggedTrade, Message } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import { getActiveUsername } from '../../utils/activeUser';
import { emptyAnswerRow, finishedRow, withStreamedText } from './answerRow';
import { buildDeskContext } from './deskContext';
import { reportFailedRun } from './failedRun';
import { endUnfinishedAnswer } from './runOutcome';
import type { Answerer, ChatRunOutcome, SendOptions, UpdateMessages } from './sendTypes';
import { streamAnswer, type Answer } from './streamAnswer';
import type { ConversationRun, ConversationRuns } from './useConversationRuns';

interface QuestionInput {
    runs: ConversationRuns;
    run: ConversationRun;
    question: Message;
    /** What the question should not show, such as the plan that it is about. */
    hiddenContext?: string;
    history: Message[];
    threadSummary?: string;
    answerer: Answerer;
    /** All that are ready, the first choice first. */
    readyModels: ReadonlyArray<{ name: string; model: string; config: ProviderConfig }>;
    configs: ProviderConfig[];
    symbol: string | null;
    marketData: HybridDataPacket | null;
    trades: LoggedTrade[];
    memoryEnabled: boolean;
    memoryWindowTokens?: number;
    strategiesEnabled: boolean;
    options: SendOptions;
    updateMessages: UpdateMessages;
    pauseSending: () => void;
    onBotReply?: (messageId: string, rawText: string) => void;
}

const isFullAnalysis = (input: QuestionInput): boolean => input.options.fullAnalysis === true;

/** Writes only while the trader of the run is still the active one. Otherwise an answer could land in another profile. */
const messageWriter = (input: QuestionInput) => {
    const { run, updateMessages } = input;
    const update = (updater: (prev: Message[]) => Message[]): void => {
        if (run.owner === getActiveUsername()) updateMessages(updater, run.conversationId);
        else run.controller.abort();
    };
    return {
        update,
        add: (message: Message): void => update(prev => [...prev, message]),
        change: (id: string, change: (message: Message) => Message): void =>
            update(prev => prev.map(m => (m.id === id ? change(m) : m))),
    };
};

const announce = (input: QuestionInput, { turn }: Answer, answerId: string): void => {
    if (!isFullAnalysis(input) || !turn || turn.interrupted) return;
    const { config, model } = input.answerer;
    void notify(
        'Analysis complete',
        `${config.name} · ${model} answered in ${(turn.workedMs / 1000).toFixed(1)}s — open the app to read it.`,
        { tag: answerId },
    );
};

/** Puts the question in the chat and the answer below it. */
export const answerQuestion = async (input: QuestionInput): Promise<ChatRunOutcome> => {
    const { runs, run, question, answerer, hiddenContext, options } = input;
    const { signal } = run.controller;
    const messages = messageWriter(input);
    const answerId = `ai-${Date.now()}`;
    messages.add(question);
    try {
        const context = await buildDeskContext({
            prompt: question.text,
            symbol: input.symbol,
            trades: input.trades,
            marketData: input.marketData,
            messageId: question.id,
            contextWindowTokens: input.memoryWindowTokens,
            memoryEnabled: input.memoryEnabled,
            task: isFullAnalysis(input) ? 'plan' : 'scan',
            providerIds: input.readyModels.map(ready => ready.config.id),
        });
        runs.showProgress();
        messages.add(emptyAnswerRow(answerId, answerer));
        const startedAt = Date.now();
        const answer = await streamAnswer({
            answerer,
            prompt: hiddenContext ? `${hiddenContext}\n\nUser Input: "${question.text}"` : question.text,
            history: [...input.history, question],
            context,
            threadSummary: input.threadSummary,
            memoryEnabled: input.memoryEnabled,
            strategiesEnabled: input.strategiesEnabled,
            image: question.images?.[0],
            symbol: input.symbol,
            trades: input.trades,
            options,
            conversationId: run.conversationId,
            startedAt,
            signal,
            show: (text, thinking) => messages.change(answerId, row => withStreamedText(row, answerer, text, thinking)),
            patch: change => messages.change(answerId, change),
        });
        // Thrown, so that the unfinished message is ended below.
        if (!runs.isCurrent(run)) throw new DOMException('Analysis aborted', 'AbortError');
        messages.change(answerId, row => finishedRow(row, answerer, answer, startedAt, context));
        announce(input, answer, answerId);
        if (answerer.bot) {
            try { input.onBotReply?.(answerId, answer.raw); } catch { /* the reply stays, also when the mailbox fails */ }
        }
        return { ok: true };
    } catch (error) {
        // Not `isCurrent`: that is also false after a newer run took over, and would hide a real error as a stop.
        const stopped = signal.aborted;
        messages.update(prev => endUnfinishedAnswer(prev, answerId, stopped));
        if (stopped) return { ok: true, unanswered: true };
        return await reportFailedRun({
            error, question, answerer,
            configs: input.configs,
            readyModels: input.readyModels,
            addMessage: messages.add,
            pauseSending: input.pauseSending,
        });
    } finally {
        runs.finish(run);
    }
};
