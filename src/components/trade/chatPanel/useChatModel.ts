import { useCallback, useMemo } from 'react';
import type { AgentBot } from '../../../services/agents/agentRoster';
import type { LiveSession } from '../../../services/trade/chatStore';
import type { ProviderConfig } from '../../../types/provider';
import { computeChatModelFallback, seatConfig } from '../../../utils/providerUtils';

interface ChatModel {
    /** The model that answers. If the picked one is gone, this is the first ready provider. */
    provider: ProviderConfig | null;
    /** Why the picked model can't answer, or null. */
    modelIssue: string | null;
    /** The settings for one seat of a panel. Null when Settings no longer has that model. */
    configForSeat: (providerId: string, modelId: string) => ProviderConfig | null;
}

/** Which model answers in this chat, and what is wrong with the choice. */
export const useChatModel = (
    providers: ProviderConfig[],
    selectedChatModel: string,
    session: LiveSession,
    bot: AgentBot | undefined,
): ChatModel => {
    const { provider, issue } = useMemo(
        () => computeChatModelFallback(providers, selectedChatModel),
        [providers, selectedChatModel],
    );
    const configForSeat = useCallback(
        (providerId: string, modelId: string) => seatConfig(providers, providerId, modelId),
        [providers],
    );

    // Panels and bots have their own models, so a stale choice here is not their problem.
    const botIssue = bot && !configForSeat(bot.providerId, bot.modelId)
        ? `${bot.name} uses "${bot.modelId}", which is no longer configured.`
        : null;
    const ownIssue = session.botId ? botIssue : issue;
    return { provider, modelIssue: session.kind === 'panel' ? null : ownIssue, configForSeat };
};
