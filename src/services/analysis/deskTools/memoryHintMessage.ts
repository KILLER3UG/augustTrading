import { harnessTurn } from '../../../utils/harnessMarks';
import { buildMemoryHints } from '../../../utils/memoryHints';
import { skillIndexRows, usableSkillRows } from '../../learning/skills/skillIndex';
import type { ChatMessage } from '../../providers/GenericProviderService';
import { extractTraderQuestion, TRADER_QUESTION_MARKER } from '../../trade/tradeChatContext';

const textOf = (content: ChatMessage['content'] | undefined): string =>
    typeof content === 'string'
        ? content
        : Array.isArray(content)
            ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n')
            : '';

/** Puts the hints before the trader's own question, so that the question stays last. */
const insertHints = (text: string, hints: string): string => {
    const at = text.lastIndexOf(TRADER_QUESTION_MARKER);
    if (at < 0) return text.trim() ? `${hints}\n\n${text}` : hints;
    const before = text.slice(0, at).trimEnd();
    return before ? `${before}\n\n${hints}\n\n${text.slice(at)}` : `${hints}\n\n${text.slice(at)}`;
};

/**
 * Adds saved memories that match the trader's message to that message, so that the model has them before it answers. Skills
 * that match are only named. Returns the messages unchanged when nothing matches or the memory can't be read.
 */
export async function withMemoryHints(messages: ChatMessage[], lastUserMessage: string | undefined): Promise<ChatMessage[]> {
    try {
        const { listProfileMemories } = await import('../../learning/facts/readFacts');
        const last = messages[messages.length - 1];
        const hints = buildMemoryHints(
            extractTraderQuestion(lastUserMessage?.trim() ? lastUserMessage : textOf(last?.content)),
            listProfileMemories().map(e => ({
                slug: e.slug, description: e.description, aliases: e.aliases,
                sensitive: e.sensitive, body: e.body,
            })),
            // Only confirmed skills in the right format: the model is told to open what is named here.
            usableSkillRows(skillIndexRows()).map(r => ({ slug: r.slug, description: r.description })),
        );
        if (hints.length === 0 || !last) return messages;
        const block = harnessTurn(hints.join('\n'));
        const content = typeof last.content === 'string'
            ? insertHints(last.content, block)
            : Array.isArray(last.content)
                ? last.content.map((part, i) => (i === 0 && part?.type === 'text' ? { ...part, text: insertHints(part.text, block) } : part))
                : last.content;
        return [...messages.slice(0, -1), { ...last, content }];
    } catch (err) {
        console.warn('[DeskTools] memory hint pass skipped:', err instanceof Error ? err.message : String(err));
        return messages;
    }
}
