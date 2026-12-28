import type { ProviderConfig } from '../../types/provider';
import { chatModelIdOf, computeChatModelFallback, isProviderReady } from '../../utils/providerUtils';
import type { ActiveBot, Answerer } from './sendTypes';

/**
 * In a bot's chat the bot answers with its own model. Elsewhere, or when the bot's model is not ready, the model chosen
 * for the chat answers, and without one the first provider that is ready.
 */
export const pickAnswerer = (
    configs: ProviderConfig[],
    /** `providerId::modelId`, because two providers can offer the same model. Older saved values are only the model. */
    selectedChatModel: string,
    bot: ActiveBot | null,
    firstReady: { config: ProviderConfig; model: string },
): Answerer => {
    const botConfig = bot
        && configs.find(c => c.id === bot.providerId && isProviderReady(c) && c.models.includes(bot.modelId));
    if (bot && botConfig) return { config: { ...botConfig, selectedModel: bot.modelId }, model: bot.modelId, bot };

    const chosen = selectedChatModel ? computeChatModelFallback(configs, selectedChatModel).provider : undefined;
    if (!chosen) return { config: firstReady.config, model: firstReady.model, bot: null };
    const model = chosen.selectedModel || chatModelIdOf(selectedChatModel);
    return { config: { ...chosen, selectedModel: model }, model, bot: null };
};
