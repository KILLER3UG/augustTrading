import { useState } from 'react';
import type { ProfileMemoryEntry } from '../../../services/learning/facts/fact';
import { flushProfileMemoryWrites } from '../../../services/learning/facts/factStore';
import { rememberProfileMemory } from '../../../services/learning/facts/writeFacts';

export interface MemoryDraft {
    slug: string;
    description: string;
    body: string;
    /** The version that was opened, so that a change made meanwhile is not overwritten. */
    version?: number;
}

/** The edit of one fact. */
export function useMemoryEdit(entries: ProfileMemoryEntry[], refresh: () => void) {
    const [draft, setDraft] = useState<MemoryDraft | null>(null);
    const [error, setError] = useState('');

    const start = ({ slug, description, body, version }: ProfileMemoryEntry): void => {
        setError('');
        setDraft({ slug, description, body, version });
    };

    const stop = (): void => {
        setDraft(null);
        setError('');
    };

    const save = async (): Promise<void> => {
        if (!draft) return;
        const current = entries.find(e => e.slug === draft.slug);
        const result = rememberProfileMemory({
            slug: draft.slug,
            description: draft.description.trim() || draft.slug,
            body: draft.body,
            kind: current?.kind ?? 'user',
            subject: current?.subject,
            // The trader wrote it, so it counts more than what August observed.
            tag: 'stated',
            ifVersion: draft.version,
        });
        if ('conflict' in result) {
            setError('This memory changed while you were editing it. Reopen it to see the current text.');
            return;
        }
        const landed = await flushProfileMemoryWrites();
        if (result.persisted === false || !landed.ok) {
            setError(result.error ?? landed.error ?? 'The change could not be saved.');
            return;
        }
        stop();
        refresh();
    };

    return { draft, error, start, stop, save, change: setDraft };
}
