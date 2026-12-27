/**
 * The name of a chat: first the trader's own question, then a short name by a model. The model's text is checked here
 * before it may replace the question.
 */
import { MessageRole, type Conversation } from '../types';
import type { SessionTitleSource } from '../types/trade';

const MAX_TITLE = 64;

export const SESSION_TITLE_MIN_WORDS = 3;
export const SESSION_TITLE_MAX_WORDS = 6;
/** Longer is a sentence. */
export const SESSION_TITLE_MAX_CHARS = 60;
/** For a name that the trader types. It may be a single word. */
export const MANUAL_TITLE_MAX_CHARS = 80;

/**
 * Whether a model's name may replace the current one: only a placeholder or the first question. A name by the trader
 * always stays, and so does an earlier one by a model.
 */
export const modelTitleMayReplace = (source?: SessionTitleSource): boolean =>
    source === undefined || source === 'default' || source === 'message';

/** Only at the ends, so an apostrophe inside the name stays. */
const stripWrappingChrome = (text: string): string =>
    text
        .replace(/^[\s"'`“”‘’]+/, '')
        .replace(/[\s"'`“”‘’]+$/, '');

/** Null when the line is no good name. */
const titleFromLine = (raw: string): string | null => {
    let line = raw.trim();
    if (!line) return null;
    line = line.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '');
    line = line.replace(/^(?:[-*•]\s+|\d+\.\s+|>\s+)+/, '');
    // Before the check for labels, so that "**Title:** …" is seen as one.
    line = line.replace(/[`*_#>]/g, ' ').trim();
    if (!line) return null;
    // "Here is a title:" is an introduction. The name is on the next line.
    if (/[:\-–—]\s*$/.test(line) && line.split(/\s+/).length <= 8) return null;
    // Some models answer in JSON.
    line = line.replace(/^\s*[[{]\s*"?title"?\s*:\s*/i, '').replace(/[\]}]\s*$/, '');
    line = line.replace(/^\s*(?:(?:session|chat|conversation)\s+)?title\s*[:\-–—]\s*/i, '');
    // The model was told to leave these words out.
    line = line.replace(/^\s*(?:session|chat|conversation)\b[\s:\-–—]*/i, '');
    line = stripWrappingChrome(line);
    line = line.replace(/\s+/g, ' ').trim();
    line = line.replace(/[\s.,;:!?…\-–—]+$/u, '').trim();
    line = stripWrappingChrome(line);
    if (!line || line.length > SESSION_TITLE_MAX_CHARS) return null;
    const words = line.split(' ').filter(Boolean);
    if (words.length < SESSION_TITLE_MIN_WORDS || words.length > SESSION_TITLE_MAX_WORDS) return null;
    return line;
};

/**
 * The first line of the answer that makes a good name of three to six words. Null without one, and then the question
 * stays.
 */
export const sanitizeSessionTitle = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    for (const line of raw.split(/\r?\n/)) {
        const candidate = titleFromLine(line);
        if (candidate) return candidate;
    }
    return null;
};

export const conversationTitle = (
    conversation: Conversation | null | undefined,
    fallback = 'New chat',
): string => {
    const stored = conversation?.title?.trim();
    if (stored) return stored;
    const firstUser = conversation?.messages.find(
        m => m.role === MessageRole.USER && (m.text || '').trim(),
    );
    const asked = (firstUser?.text || '').replace(/\s+/g, ' ').trim();
    if (!asked) return fallback;
    return asked.length > MAX_TITLE ? `${asked.slice(0, MAX_TITLE - 3).trimEnd()}…` : asked;
};
