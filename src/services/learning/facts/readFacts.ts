/** Lists facts. Deleted and replaced ones are left out, unless a function is about them. */

import { getActiveUsername } from '../../../utils/activeUser';
import type { ProfileMemoryEntry } from './fact';
import { serializeFact } from './factFile';
import { allFacts } from './factStore';

const MANY_FACTS = 200;

/** The oldest first. */
export const listProfileMemories = (username = getActiveUsername()): ProfileMemoryEntry[] =>
    allFacts(username).filter(f => !f.deletedAt && !f.invalidatedAt);

export const getProfileMemory = (slug: string, username?: string): ProfileMemoryEntry | undefined =>
    listProfileMemories(username).find(f => f.slug === slug);

/** Deleted facts that can still be brought back, the last deleted first. */
export const listDeletedProfileMemories = (username = getActiveUsername()): ProfileMemoryEntry[] =>
    allFacts(username).filter(f => f.deletedAt).sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));

interface ProfileMemoryPressure {
    entries: number;
    bytes: number;
    level: 'ok' | 'soft';
    message: string;
}

/** How full the memory is. It is only advice: a new fact is never refused because there are many. */
export const profileMemoryPressure = (username = getActiveUsername()): ProfileMemoryPressure => {
    const facts = allFacts(username);
    const entries = facts.filter(f => !f.deletedAt).length;
    const bytes = facts.reduce((sum, f) => sum + serializeFact(f).length, 0) * 2;
    if (entries < MANY_FACTS) return { entries, bytes, level: 'ok', message: '' };
    return {
        entries, bytes, level: 'soft',
        message: `Memory holds ${entries} entries — nothing is blocked, but consolidating or forgetting a few near-duplicates keeps the index readable.`,
    };
};
