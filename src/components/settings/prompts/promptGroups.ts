import { PROMPT_REGISTRY, type PromptRegistryEntry } from '../../../constants/promptRegistry';

/** In the order they are shown. The key is the start of a prompt's id. */
const GROUP_LABELS: Record<string, string> = {
    analysis: 'Analysis',
    learning: 'Learning',
    strategy: 'Strategy',
    notebook: 'Memory',
};

export interface PromptGroup {
    key: string;
    label: string;
    entries: PromptRegistryEntry[];
}

const groupKeyOf = (id: string): string => id.split('.')[0] || 'other';

/** All prompts by group: first the known groups, then the others from A to Z. */
export const PROMPT_GROUPS: PromptGroup[] = (() => {
    const known = Object.keys(GROUP_LABELS);
    const used = new Set(PROMPT_REGISTRY.map(entry => groupKeyOf(entry.id)));
    const others = [...used].filter(key => !known.includes(key)).sort();
    return [...known.filter(key => used.has(key)), ...others].map(key => ({
        key,
        label: GROUP_LABELS[key] ?? 'Other',
        entries: PROMPT_REGISTRY.filter(entry => groupKeyOf(entry.id) === key),
    }));
})();

export const promptFileName = (entry: PromptRegistryEntry): string => `${entry.id.replace(/\./g, '-')}.md`;

/** Looks in the name, the description, the id and the places of use, in all groups. */
export const searchPrompts = (query: string): PromptRegistryEntry[] => {
    const wanted = query.trim().toLowerCase();
    return PROMPT_REGISTRY.filter(entry =>
        [entry.name, entry.description, entry.id, ...entry.usage].some(text => text.toLowerCase().includes(wanted)));
};
