/** Picks the few memories that fit what the trader is looking at, to put beside their message. No model is asked. */
import { clipSnippet, contextWords, matchContext, type TurnContext } from './contextMatch';
import { readMemoryNotes } from './memoryNotes';

export interface MemoryRecallProfileEntry {
    slug: string;
    title?: string;
    description: string;
    body: string;
    updatedAt?: string;
    sensitive?: boolean;
    aliases?: readonly string[];
    deletedAt?: string;
    invalidatedAt?: string;
}

export interface PreTurnMemoryRecallInput extends TurnContext {
    memoryMd?: string | null;
    profileEntries?: readonly MemoryRecallProfileEntry[] | null;
    maxItems?: number;
}

export interface RecalledMemoryItem {
    id: string;
    source: 'memory_md' | 'profile';
    score: number;
    matchedTerms: string[];
    text: string;
    updatedAt: string;
}

export interface PreTurnMemoryRecallResult {
    items: RecalledMemoryItem[];
    promptTailBlock: string;
}

interface Candidate {
    id: string;
    source: RecalledMemoryItem['source'];
    searchText: string;
    displayText: string;
    updatedAt: string;
}

/** A note about a mistake or a rule is worth a little more. */
const RULE_WORD_RE = /\b(?:autopsy|leak|cooldown|giveback|stop-out|revenge|rule|avoid|never)\b/i;

/** Private, deleted and outdated facts are left out. */
const listCandidates = (input: PreTurnMemoryRecallInput): Candidate[] => {
    const candidates: Candidate[] = [];
    for (const note of readMemoryNotes(input.memoryMd ?? '')) {
        candidates.push({
            id: note.id,
            source: 'memory_md',
            searchText: note.body,
            displayText: note.day ? `[${note.day}] ${clipSnippet(note.body)}` : clipSnippet(note.body),
            updatedAt: note.day || '',
        });
    }

    for (const entry of input.profileEntries ?? []) {
        if (!entry || entry.sensitive === true || entry.deletedAt || entry.invalidatedAt) continue;
        const searchParts = [
            entry.slug,
            entry.title ?? '',
            entry.description ?? '',
            entry.body ?? '',
            ...(entry.aliases ?? []),
        ];
        const summary = entry.description?.trim() || clipSnippet(entry.body ?? '');
        if (!summary) continue;
        candidates.push({
            id: `profile:${entry.slug}`,
            source: 'profile',
            searchText: searchParts.join(' '),
            displayText: `${entry.slug}: ${clipSnippet(`${summary}${entry.body && entry.body !== summary ? ` — ${entry.body}` : ''}`, 200)}`,
            updatedAt: entry.updatedAt ?? '',
        });
    }
    return candidates;
};

/** At most `maxItems` memories, 3 unless told otherwise. */
export const selectPreTurnMemories = (input: PreTurnMemoryRecallInput): PreTurnMemoryRecallResult => {
    const none: PreTurnMemoryRecallResult = { items: [], promptTailBlock: '' };
    const maxItems = Math.max(0, Math.min(8, input.maxItems ?? 3));
    const words = contextWords(input);
    if (maxItems === 0 || !words) return none;

    const scored: RecalledMemoryItem[] = [];
    const seen = new Set<string>();
    for (const { id, source, searchText, displayText, updatedAt } of listCandidates(input)) {
        const { score, matchedTerms } = matchContext(words, searchText);
        if (score === 0) continue;
        const dedupeKey = displayText.toLowerCase().replace(/\s+/g, ' ').trim();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        scored.push({ id, source, score: score + (RULE_WORD_RE.test(searchText) ? 1 : 0), matchedTerms, text: displayText, updatedAt });
    }

    scored.sort((a, b) =>
        b.score - a.score
        || b.updatedAt.localeCompare(a.updatedAt)
        || a.id.localeCompare(b.id));

    const items = scored.slice(0, maxItems);
    if (items.length === 0) return none;

    const promptTailBlock = [
        '<recalled_memory>',
        '[RECALLED MEMORY — context-matched prior notes; hints only, live tape wins]',
        ...items.map(item => `- ${item.text}`),
        '</recalled_memory>',
    ].join('\n');

    return { items, promptTailBlock };
};
