import { useCallback, useRef } from 'react';
import type { ThreadSelection } from '../utils/agentThreads';
import type { AgentBot } from '../services/agents/agentRoster';
import type { UseBotMailboxResult } from './useBotMailbox';
import { buildBotSystemPrompt } from '../services/agents/botMailbox';
import { readBotSystemMarkdown, readBotMemoryMarkdown } from '../services/bots/BotMemoryService';

/**
 * ─── Bot Mode — pipeline bridge ────────────────
 * The analysis pipeline is instantiated above the roster state, so it reads
 * the active bot and dispatches replies through refs. The CALLER assigns
 * `botThreadStateRef.current` and `mailboxRef.current` during render once the
 * roster and mailbox exist (the same pattern as `handleSendMessageRef`; see
 * docs/engineering/conventions.md, "two idioms that look like mistakes").
 * Lifted out of `App` (O-105) unchanged.
 */
export function useBotPipelineBridge() {
    const botThreadStateRef = useRef<{ thread: ThreadSelection; bots: AgentBot[] }>({
        thread: { kind: 'team' },
        bots: [],
    });
    const mailboxRef = useRef<UseBotMailboxResult | null>(null);
    const getActiveBotForPipeline = useCallback(() => {
        const { thread, bots: roster } = botThreadStateRef.current;
        if (thread.kind !== 'bot') return null;
        const bot = roster.find(b => b.id === thread.botId);
        if (!bot) return null;
        return {
            id: bot.id,
            name: bot.name,
            providerId: bot.providerId,
            modelId: bot.modelId,
            systemPrompt: buildBotSystemPrompt(bot, {
                persona: readBotSystemMarkdown(bot.id),
                notes: readBotMemoryMarkdown(bot.id),
                teammates: roster,
            }),
        };
    }, []);
    const handleBotReplyForPipeline = useCallback((messageId: string, rawText: string): void => {
        const { thread, bots: roster } = botThreadStateRef.current;
        if (thread.kind !== 'bot') return;
        const bot = roster.find(b => b.id === thread.botId);
        if (!bot) return;
        // User-initiated turn: its DMs start a fresh chain at hop 0.
        mailboxRef.current?.dispatchFromBotReply(bot, messageId, rawText, 0);
    }, []);

    return { botThreadStateRef, mailboxRef, getActiveBotForPipeline, handleBotReplyForPipeline };
}
