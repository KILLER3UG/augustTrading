/**
 * A fact that August remembers about the trader: who they are, how they want August to work, or what they are busy with.
 * What the market taught August is kept in the notebook's other folders.
 */

const KINDS = ['user', 'feedback', 'project', 'reference'] as const;
const SUBJECTS = ['profile', 'preference', 'topic', 'area', 'person'] as const;

/** `user`: who they are. `feedback`: how August should work. `project`: what goes on now. `reference`: where to find something. */
export type ProfileMemoryKind = typeof KINDS[number];
export type FactSubject = typeof SUBJECTS[number];

export interface ProfileMemoryEntry {
    /** Names the fact, in lowercase with dashes. Saving the same slug again changes the fact. */
    slug: string;
    /** The name that the trader sees, 2 to 5 words. */
    title?: string;
    /** One line that says when the fact matters. It is in every prompt, and the body is not. */
    description: string;
    kind: ProfileMemoryKind;
    body: string;
    /** `auto` is August's own learning, without the trader asking. */
    source?: 'model' | 'auto' | 'user';
    author?: 'trader' | 'model';
    createdAt: string;
    updatedAt: string;
    /** Goes up by 1 with every change. Missing means 1. */
    version?: number;
    /** The trader said it, August saw it happen, or August concluded it. Missing means `stated`. */
    tag?: 'stated' | 'observed' | 'inferred';
    /** About health, money or identity. It is saved only when the trader allows that, and never put into a prompt unasked. */
    sensitive?: boolean;
    /** Other words for the fact, such as "bun" for `user-runs-bun`. */
    aliases?: string[];
    /** What the fact is about. Read it with `subjectOf`, because old facts do not have it. */
    subject?: FactSubject;
    /** The heading on the memory page. Read it with `memorySectionOf`. */
    section?: string;
    /** The chat in which it was saved. */
    sourceSession?: string;
    /** The tool call that saved it. */
    sourceTurnId?: string;
    /** A deleted fact can be brought back for 30 days. */
    deletedAt?: string;
    deletedBy?: 'trader' | 'model';
    /** Since when the present text is true. */
    validFrom?: string;
    /** When it stopped being true. The fact stays saved so that the trader can look it up, but models never see it. */
    invalidatedAt?: string;
    invalidatedBy?: 'trader' | 'model' | 'consolidation';
    /** The fact that replaced it. */
    supersededBy?: string;
    /** The text before the last change. */
    previous?: { body: string; description: string; updatedAt: string };
    /** The facts that were merged into this one. When all of them are forgotten, this one goes too. */
    derivedFrom?: string[];
}

export const PROFILE_MEMORY_MAX_BODY_CHARS = 20_000;

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null => values.find(v => v === value) ?? null;
export const normalizeKind = (value: unknown): ProfileMemoryKind | null => oneOf(KINDS, value);
export const normalizeSubject = (value: unknown): FactSubject | null => oneOf(SUBJECTS, value);

const SUBJECT_OF_KIND: Record<ProfileMemoryKind, FactSubject> = {
    user: 'profile', feedback: 'preference', project: 'area', reference: 'topic',
};

export const subjectOf = ({ subject, kind }: Pick<ProfileMemoryEntry, 'subject' | 'kind'>): FactSubject => subject ?? SUBJECT_OF_KIND[kind];

/** Whether a fact may be shown without being asked for: it is not private, and the trader said it themselves. */
export const isOpen = (fact: ProfileMemoryEntry): boolean =>
    !fact.sensitive && fact.tag !== 'observed' && fact.tag !== 'inferred';

/** Makes a slug from any text. */
export const slugify = (name: string): string =>
    (name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
