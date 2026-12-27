/**
 * The prompt for a simple chat answer without tools. It tells the model not to repeat its instructions, because one
 * that can't think separately would otherwise write its plan into the answer. It can't be changed in Settings.
 */
import { buildChatSurfaceSystemPrompt, REASONING_CHANNEL_PROMPT } from './tradingKernel';

export { REASONING_CHANNEL_PROMPT };

export const CASUAL_CHAT_SYSTEM_PROMPT = `You are a helpful and concise AI assistant specializing in futures trading concepts.

${REASONING_CHANNEL_PROMPT}

OUTPUT: answer directly, in prose, from the first sentence. No restated instructions, no section template, no "here's my thinking" or "final output" preamble, and no narration of what you are about to say. Anything you work out before answering stays out of this reply.`;

/** Built from the same `tradingKernel` as the desk's prompt, so that both say the same. */
export const CHAT_SURFACE_SYSTEM_PROMPT = buildChatSurfaceSystemPrompt('standard');
