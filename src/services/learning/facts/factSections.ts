/** The headings that facts have on the memory page, in the export and in prompts. A model can make a new one by using it. */

import { subjectOf, type FactSubject, type ProfileMemoryEntry } from './fact';

/** For facts without a heading of their own, in the order they are shown. */
const SECTION_OF_SUBJECT: Record<FactSubject, string> = {
    preference: 'Preferences', profile: 'Profile', topic: 'Topics', person: 'People', area: 'Areas',
};
export const DEFAULT_MEMORY_SECTIONS: readonly string[] = Object.values(SECTION_OF_SUBJECT);

/** Makes `risk_management` into "Risk Management". A name with capitals stays as it is, such as "BTC". */
export const normalizeMemorySection = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const text = raw.trim().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').slice(0, 40);
    if (!text) return null;
    return /[A-Z]/.test(text) ? text : text.split(' ').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
};

export const memorySectionOf = (fact: Pick<ProfileMemoryEntry, 'section' | 'subject' | 'kind'>): string =>
    normalizeMemorySection(fact.section) ?? SECTION_OF_SUBJECT[subjectOf(fact)];

/** Without doubles: first the headings that a model made, by name, and then the usual ones. */
export const orderMemorySections = (labels: readonly string[]): string[] => {
    const unique = [...new Set(labels.filter(Boolean))];
    const own = unique.filter(label => !DEFAULT_MEMORY_SECTIONS.includes(label)).sort((a, b) => a.localeCompare(b));
    return [...own, ...DEFAULT_MEMORY_SECTIONS.filter(label => unique.includes(label))];
};

/** For the heading's id on the page. */
export const memorySectionSlug = (label: string): string =>
    label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
