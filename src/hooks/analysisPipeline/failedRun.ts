import { offlineQueue } from '../../services/infrastructure/OfflineQueueService';
import { MessageRole, type Message } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import { getActiveUsername } from '../../utils/activeUser';
import { modelsUsed } from './answerRow';
import { classifyRunFailure, resolveQuotaFlaggedModel, sanitizeFallbackErrorMessage } from './runOutcome';
import type { Answerer, ChatRunOutcome } from './sendTypes';

interface FailedRun {
    error: unknown;
    question: Message;
    answerer: Answerer;
    configs: ProviderConfig[];
    readyModels: ReadonlyArray<{ name: string; model: string }>;
    /** Adds a message to the conversation of the run. */
    addMessage: (message: Message) => void;
    /** Stops sending for a while. */
    pauseSending: () => void;
}

const fromAugust = (text: string, extra: Partial<Message> = {}): Message => ({
    id: `err-${Date.now()}`,
    role: MessageRole.SYSTEM,
    createdAt: new Date().toISOString(),
    text,
    ...extra,
});

/** Keeps the question until August is online again. False when that failed. */
const queueUntilOnline = async (question: Message): Promise<boolean> => {
    try {
        await offlineQueue.add({
            type: 'analysis',
            username: getActiveUsername(),
            payload: { prompt: question.text, images: question.images ?? [] },
        });
        return true;
    } catch (error) {
        console.warn('[Pipeline] Failed to queue offline request:', error);
        return false;
    }
};

/** Tells the trader why there is no answer. */
export const reportFailedRun = async (run: FailedRun): Promise<ChatRunOutcome> => {
    const kind = classifyRunFailure(run.error);
    if (kind === 'rate-limit') {
        run.pauseSending();
        return { ok: false };
    }
    if (kind === 'quota') {
        const model = resolveQuotaFlaggedModel(run.error, run.configs, run.readyModels) || 'an enabled AI';
        run.addMessage(fromAugust(`Model "${model}" has exceeded its usage quota.`));
        return { ok: false };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine && await queueUntilOnline(run.question)) {
        run.addMessage(fromAugust("You're offline — this analysis was queued and will run automatically when you're back online."));
        // The queue has it now, so nothing is left to retry here.
        return { ok: true, unanswered: true };
    }
    const reason = sanitizeFallbackErrorMessage(run.error instanceof Error ? run.error.message : 'An unknown error occurred.');
    run.addMessage(fromAugust(reason, {
        // `error` is what the chat shows. `text` is for the export.
        error: reason,
        // For the button that sends the same question again.
        retryOf: { userMessageId: run.question.id },
        // So that it shows in the chat of the bot that failed.
        modelsUsed: modelsUsed(run.answerer),
    }));
    return { ok: false };
};
