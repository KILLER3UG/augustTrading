/** The list of facts that is in every prompt: one line for each fact, without its body. The model opens a fact with `memory_read`. */

import { UNBOUNDED_INDEX_LINES } from '../../../utils/promptIndexBudget';
import { isOpen, type ProfileMemoryEntry } from './fact';
import { memorySectionOf, orderMemorySections } from './factSections';
import { listProfileMemories } from './readFacts';

/** Only when the list has a limit, which it has for a small model. */
const MAX_LINE_CHARS = 150;
const MAX_ALIASES = 2;
const MAX_ALIAS_CHARS = 20;

/** The aliases are the trader's own words for the fact, so a long description is cut before they are. */
const factLine = ({ kind, slug, aliases = [], description }: ProfileMemoryEntry, isLimited: boolean): string => {
    const words = aliases.map(a => a.trim()).filter(Boolean).slice(0, MAX_ALIASES).map(a => a.slice(0, MAX_ALIAS_CHARS));
    const aliasPart = words.length > 0 ? ` ~${words.join(', ')}` : '';
    const max = isLimited ? Math.max(40, MAX_LINE_CHARS - aliasPart.length) : Infinity;
    return `- [${kind}] ${slug}${aliasPart} — ${description.length > max ? `${description.slice(0, max - 1)}…` : description}`;
};

const entries = (count: number): string => `${count} entr${count === 1 ? 'y' : 'ies'}`;

/** Private facts, and ones that the trader never said, are left out. Empty when there is nothing to list. */
export const buildProfileMemoryIndex = (username?: string, maxLines = UNBOUNDED_INDEX_LINES): string => {
    const facts = listProfileMemories(username).filter(isOpen);
    if (facts.length === 0) return '';
    const isLimited = maxLines > 0 && maxLines < UNBOUNDED_INDEX_LINES;
    const newest = isLimited ? facts.slice(-maxLines) : facts;
    const left = facts.length - newest.length;
    const sectionNames = orderMemorySections(facts.map(memorySectionOf)).slice(0, 6).map(s => s.slice(0, 20));
    return [
        `## Your memory about this user — ${entries(facts.length)}. These are collaboration facts (who they are, how they want you to work, their trading habits and ongoing context); market lessons belong in the notebook. When one matters, pull its full body with memory_read. When you do not know a slug or a category, call memory_read with a query or a section — it searches slug, title, description, aliases and body. If this session teaches you something durable about the USER, save it with memory_add (it refuses a near-duplicate and names the row to edit instead), and EDIT an existing row with memory_update, which needs the version memory_read shows you.`,
        `SECTIONS (display groups; reuse one, or pass a concise new name like "Trading" or "Risk"): ${sectionNames.join(' · ')}`,
        ...orderMemorySections(newest.map(memorySectionOf)).flatMap(section => [
            `### ${section}`,
            ...newest.filter(f => memorySectionOf(f) === section).map(f => factLine(f, isLimited)),
        ]),
        ...(left > 0 ? [`…${left} older entr${left === 1 ? 'y' : 'ies'} not listed — memory_read with slug "all" shows every entry.`] : []),
    ].join('\n');
};
