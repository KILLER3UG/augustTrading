/**
 * How many letters a bot's notes may take in a prompt. In a file without imports, so that tests can replace
 * BotMemoryService without losing these numbers.
 */

/** What ONE agent gets when the caller has not said how many are sharing the
 *  allowance — the conservative default. */
export const BOT_MEMORY_PER_AGENT_CHAR_BUDGET = 900;

/**
 * For all bots of a prompt together. Alone, a bot gets `SINGLE_AGENT_MEMORY_BUDGET`. Not much more than the notebook
 * gets.
 */
export const BOT_MEMORY_TOTAL_CHAR_BUDGET = 1800;
