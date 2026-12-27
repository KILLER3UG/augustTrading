/**
 * Has a model name a chat, once, after the first answer. Until then the first line of the question is the name. The
 * caller uses the result only if that is still the name, so a trader's own name stays. This never holds up a turn:
 * nobody waits for it, and if it fails nothing changes. It uses the model for background work from Settings, else the
 * chat's own.
 */

import type { ProviderConfig } from '../../types/provider';
import {
    modelTitleMayReplace,
    sanitizeSessionTitle,
    SESSION_TITLE_MAX_CHARS,
    SESSION_TITLE_MAX_WORDS,
    SESSION_TITLE_MIN_WORDS,
} from '../../utils/conversationTitle';

export { modelTitleMayReplace, sanitizeSessionTitle };
export { SESSION_TITLE_MAX_CHARS, SESSION_TITLE_MAX_WORDS, SESSION_TITLE_MIN_WORDS };

const SYSTEM_INSTRUCTION = 'You name trading conversations. Answer with the title only — no explanation, no quotes and no markdown.';

/** A name needs only the subject, so little of the text is sent. */
const MAX_QUESTION_CHARS = 1_200;
const MAX_ANSWER_CHARS = 1_800;

const clip = (text: string, max: number): string =>
    (text.length > max ? text.slice(0, max) : text);

const titlePrompt = (question: string, answer: string): string => [
    `Name the conversation below in ${SESSION_TITLE_MIN_WORDS} to ${SESSION_TITLE_MAX_WORDS} words.`,
    '- Name the actual subject: the instrument, setup, level or decision (for example: "BTC funding exhaustion short").',
    '- Plain text on one line. No quotes, no markdown, no trailing punctuation.',
    '- Never start with "Session", "Chat" or "Conversation".',
    '',
    `TRADER: ${question}`,
    `DESK: ${answer}`,
    '',
    'TITLE:',
].join('\n');

export interface GenerateSessionTitleInput {
    /** The first question the trader asked in this thread. */
    question: string;
    /** The settled answer that followed it. */
    answer: string;
    /** Used when no model for background work is set. */
    fallback?: ProviderConfig | null;
    /** The trader whose profile names the memory provider. */
    username?: string;
}

/**
 * Returns a cleaned name, or null when there is nothing to name, no provider, or no good answer. Callers still need a
 * `.catch`.
 */
export const generateSessionTitle = async ({
    question,
    answer,
    fallback = null,
    username,
}: GenerateSessionTitleInput): Promise<string | null> => {
    const asked = clip(question.replace(/\s+/g, ' ').trim(), MAX_QUESTION_CHARS);
    const replied = clip(answer.replace(/\s+/g, ' ').trim(), MAX_ANSWER_CHARS);
    if (!asked || !replied) return null;
    const [{ getQuickResponse }, { resolveMemoryConfig }] = await Promise.all([
        import('../providers/GenericProviderService'),
        import('../learning/MemoryModelService'),
    ]);
    let resolved: ProviderConfig | null;
    try {
        resolved = await resolveMemoryConfig(username);
    } catch {
        resolved = null;
    }
    const config = resolved ?? fallback;
    if (!config) return null;
    const raw = await getQuickResponse(config, titlePrompt(asked, replied), SYSTEM_INSTRUCTION, {
        // More than a name needs, so that a reasoning model has room for its thinking.
        maxTokens: 120,
        temperature: 0.2,
    });
    return sanitizeSessionTitle(raw);
};
