import { HARNESS_CONTRACT_PROMPT } from '../../../constants/prompts';
import type { ChatMessage } from '../../providers/GenericProviderService';
import { deskToolsMandateFor, TEXT_TOOL_FALLBACK_PROMPT } from '../deskToolShared';

const CATALOGUE_HEAD = '\n\n**TOOL CATALOGUE (call load_tools with these names)**\n';

/**
 * Adds the rules for using tools to the system prompt, and the harness contract, which tells the model that August
 * writes some of the user messages. Either is left out when the prompt already has it. `catalogue` lists the tools
 * that the model can load when it needs them.
 */
export function withDeskToolsSystemPrompt(
    messages: ChatMessage[],
    nativeTools: boolean,
    offeredTools?: readonly string[],
    catalogue?: string,
): ChatMessage[] {
    const rules = [
        deskToolsMandateFor(offeredTools, Boolean(catalogue)),
        nativeTools ? '' : TEXT_TOOL_FALLBACK_PROMPT,
        catalogue ? `${CATALOGUE_HEAD}${catalogue}` : '',
    ].join('');
    const out = messages.map(m => ({ ...m }));
    const at = out.findIndex(m => m.role === 'system');
    if (at < 0) return [{ role: 'system', content: `${HARNESS_CONTRACT_PROMPT}\n\n${rules}` }, ...out];

    const content = out[at].content;
    const before = typeof content === 'string' ? content : '';
    if (!before.includes('DESK TOOLS')) {
        const contract = before.includes('HARNESS CONTRACT') ? '' : `${HARNESS_CONTRACT_PROMPT}\n\n`;
        out[at].content = `${contract}${before}\n\n${rules}`.trim();
    } else if (catalogue && !before.includes('TOOL CATALOGUE')) {
        // The caller wrote the rules itself and can't know which tools this turn left out.
        out[at].content = `${before}${CATALOGUE_HEAD}Only the core tools are loaded on this turn. Call \`load_tools\` with exact names from this list before you rely on one.\n${catalogue}`;
    }
    return out;
}
