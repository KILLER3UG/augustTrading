import type { LoggedTrade, Message } from '../../types';
import type { ToolTurnOutcome } from '../../services/trade/toolTurn';
import { threadForProvider } from '../../utils/agentThreads';
import { createDeltaCoalescer } from '../../utils/streamCoalescerCore';
import { splitThinkingFromOutput } from '../../utils/thinkingSplit';
import type { DeskContext } from './deskContext';
import type { ActiveBot, Answerer, SendOptions } from './sendTypes';

export interface AnswerRequest {
    answerer: Answerer;
    /** With the hidden context. */
    prompt: string;
    /** The conversation, with the new message at the end. */
    history: Message[];
    context: DeskContext;
    /** The older messages in short, when they no longer fit. */
    threadSummary?: string;
    memoryEnabled: boolean;
    strategiesEnabled: boolean;
    image?: string;
    symbol: string | null;
    trades: LoggedTrade[];
    options: SendOptions;
    /** For a lesson, to say where it came from. */
    conversationId: string | null;
    startedAt: number;
    signal: AbortSignal;
    /** Shows the answer so far. */
    show: (text: string, thinking: string) => void;
    /** Changes the message that the answer is written in. */
    patch: (change: (message: Message) => Message) => void;
}

export interface Answer {
    text: string;
    /** For the mailbox of the bots. Unlike `text` it is never empty when the model wrote only its thinking. */
    raw: string;
    thinking: string;
    /** Null for a bot, which has no tools. */
    turn: ToolTurnOutcome | null;
}

type Paint = (text: string, thinking: string) => void;

/** A bot only talks: it gets its own chat, and neither tools nor what the desk knows. */
const streamBot = async (request: AnswerRequest, bot: ActiveBot, paint: Paint): Promise<Answer> => {
    let text = '';
    let thinking = '';
    const { streamChatAnswer } = await import('../../services/providers/chatAnswer');
    const full = await streamChatAnswer(
        request.answerer.config,
        request.prompt,
        threadForProvider(request.history, bot.providerId, bot.modelId, bot.id),
        bot.systemPrompt,
        {
            signal: request.signal,
            effort: request.options.reasoningEffort,
            onReasoning: delta => { thinking += delta; paint(text, thinking); },
            onText: delta => { text += delta; paint(text, thinking); },
            onReset: () => { text = ''; paint(text, thinking); },
        },
    );
    const split = splitThinkingFromOutput(thinking, full);
    return { text: split.output, raw: split.output || full, thinking: split.thinking, turn: null };
};

/** The same desk, with the same tools, as in the chat dock. */
const streamDesk = async (request: AnswerRequest, paint: Paint, flush: () => void): Promise<Answer> => {
    const [{ runChatSurfaceTurn }, { shouldRequireTools }] = await Promise.all([
        import('../../services/trade/chatSurfaceTurn'),
        import('../../services/trade/chatSurface/grounding'),
    ]);
    const { options, prompt } = request;
    const fullAnalysis = options.fullAnalysis === true;
    const turn = await runChatSurfaceTurn({
        config: request.answerer.config,
        history: request.history,
        prompt,
        threadSummary: request.threadSummary,
        memoryEnabled: request.memoryEnabled,
        strategiesEnabled: request.strategiesEnabled,
        extraContext: request.context.extraContext,
        memoryRecipe: request.context.memoryRecipe,
        image: request.image,
        symbol: request.symbol,
        interval: options.interval,
        trades: request.trades,
        effort: options.reasoningEffort,
        requireTools: shouldRequireTools(prompt, fullAnalysis),
        // Beside `requireTools`, so that a notice can tell the button from a question about the market.
        fullAnalysis,
        sessionId: request.conversationId ?? undefined,
        signal: request.signal,
        startedAt: request.startedAt,
        patch: change => {
            flush();
            request.patch(change);
        },
        paint,
    });
    return { text: turn.text, raw: turn.text, thinking: turn.reasoning, turn };
};

/** Asks the model and shows the answer while it comes in, once per frame. */
export const streamAnswer = async (request: AnswerRequest): Promise<Answer> => {
    let shownText = '';
    let shownThinking = '';
    const frames = createDeltaCoalescer({
        onFlush: batch => {
            shownText = batch.text ?? shownText;
            shownThinking = batch.reasoningFull ?? shownThinking;
            request.show(shownText, shownThinking);
        },
    });
    const paint: Paint = (text, thinking) => {
        frames.setText(text);
        frames.setReasoning(thinking);
    };
    const flush = (): void => frames.flush();
    request.signal.addEventListener('abort', flush, { once: true });
    try {
        const { bot } = request.answerer;
        return bot ? await streamBot(request, bot, paint) : await streamDesk(request, paint, flush);
    } finally {
        request.signal.removeEventListener('abort', flush);
        flush();
    }
};
