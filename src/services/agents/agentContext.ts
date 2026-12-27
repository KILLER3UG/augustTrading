/**
 * Puts together what a bot is in a prompt: its character, its notes and its model. Every page uses this, so that a bot
 * knows the same everywhere.
 */

import { getBotMemoryContext } from '../bots/BotMemoryService';
import {
    BOT_MEMORY_PER_AGENT_CHAR_BUDGET,
    BOT_MEMORY_TOTAL_CHAR_BUDGET,
} from '../bots/botMemoryBudget';
import { seatPersonaPrompt } from './seatPersonas';

/** A full bot, or only the parts that background work has. */
type AgentLike = {
    id: string;
    name: string;
    providerId: string;
    modelId?: string;
    customPrompt?: string;
};

/** What the bot is asked about, so that notes on other coins are left out. */
interface AgentSetupQuery {
    coin?: string;
    direction?: string;
    family?: string;
    regime?: string;
    /** The trader's own coins, to recognize notes about other ones. */
    knownCoins?: string[];
}

export interface ResolvedAgentContext {
    botId: string;
    /** The roster name. Rows are claimed by THIS, never by the model slug. */
    name: string;
    persona: string;
    notes: string;
    providerId: string;
    modelId?: string;
}

/**
 * `budgetChars` is how long the notes may be. The default is for several bots together; a bot alone gets
 * `SINGLE_AGENT_MEMORY_BUDGET`.
 */
export const resolveAgentContext = (
    bot: AgentLike,
    setup?: AgentSetupQuery,
    budgetChars: number = BOT_MEMORY_PER_AGENT_CHAR_BUDGET,
): ResolvedAgentContext => ({
    botId: bot.id,
    name: bot.name,
    persona: seatPersonaPrompt(bot),
    notes: getBotMemoryContext(bot.id, setup, budgetChars),
    providerId: bot.providerId,
    modelId: bot.modelId,
});

/** For a bot that answers alone. */
export const SINGLE_AGENT_MEMORY_BUDGET = BOT_MEMORY_TOTAL_CHAR_BUDGET;
