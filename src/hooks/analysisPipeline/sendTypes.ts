import type { ProviderConfig } from '../../types/provider';
import type { ReasoningEffort } from '../../services/providers/reasoningControls';
import type { Message } from '../../types';

export type UpdateMessages = (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;

/** How a send ended. The offline queue tries again only on `ok: false`. */
export interface ChatRunOutcome {
    /** False: no answer, and worth another try (provider error, rate limit, quota, or no provider ready). */
    ok: boolean;
    /** No answer yet: stopped, or put off until online. */
    unanswered?: boolean;
}

export interface SendOptions {
    /** A question about an earlier message. It reuses that message's chart text. */
    followUpFromMessageId?: string;
    /** The coin on screen. Used only when the prompt names none. */
    symbol?: string;
    interval?: string;
    /** The thinking step from the composer. `auto` or omitted: the default for the task. */
    reasoningEffort?: ReasoningEffort;
    /** The trader pressed Full analysis, so the answer must use tools. */
    fullAnalysis?: boolean;
}

/** The bot whose chat is open. */
export interface ActiveBot {
    id: string;
    name: string;
    providerId: string;
    modelId: string;
    systemPrompt: string;
}

/** Who answers a message. */
export interface Answerer {
    config: ProviderConfig;
    model: string;
    /** Null: the desk answers, with its tools. */
    bot: ActiveBot | null;
}
