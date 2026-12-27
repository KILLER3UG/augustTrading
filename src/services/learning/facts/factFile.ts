/** One fact as a file: a head with one line for each field, and the body below it. */

import { normalizeKind, normalizeSubject, type ProfileMemoryEntry } from './fact';

const SCHEMA = 'profile-fact-1';

const oneLine = (text: string): string => text.replace(/\r?\n/g, ' ');

export const serializeFact = (fact: ProfileMemoryEntry): string => {
    const { previous, version } = fact;
    const fields: Array<[key: string, value: string | undefined]> = [
        ['title', fact.title],
        ['source', fact.source],
        ['author', fact.author],
        ['tag', fact.tag],
        ['subject', fact.subject],
        ['section', fact.section],
        ['sensitive', fact.sensitive === true ? 'true' : undefined],
        ['aliases', fact.aliases?.join(', ')],
        ['version', typeof version === 'number' && version > 0 ? String(version) : undefined],
        ['session', fact.sourceSession],
        ['turn', fact.sourceTurnId],
        ['deleted', fact.deletedAt],
        ['deletedBy', fact.deletedBy],
        ['validFrom', fact.validFrom],
        ['invalidatedAt', fact.invalidatedAt],
        ['supersededBy', fact.supersededBy],
        ['invalidatedBy', fact.invalidatedBy],
        ['derived', fact.derivedFrom?.join(', ')],
    ];
    return [
        '---',
        `schema: ${SCHEMA}`,
        `slug: ${oneLine(fact.slug)}`,
        `kind: ${fact.kind}`,
        `description: ${oneLine(fact.description)}`,
        `created: ${fact.createdAt}`,
        `updated: ${fact.updatedAt}`,
        ...fields.flatMap(([key, value]) => value ? [`${key}: ${oneLine(value)}`] : []),
        // As JSON, so that the line breaks of the old text survive on one line.
        ...(previous ? [
            `prevUpdated: ${previous.updatedAt}`,
            `prevDesc: ${JSON.stringify(previous.description)}`,
            `prevBody: ${JSON.stringify(previous.body)}`,
        ] : []),
        '---',
        '',
        fact.body,
        '',
    ].join('\n');
};

const readPrevious = (fields: Record<string, string | undefined>): ProfileMemoryEntry['previous'] => {
    const { prevUpdated, prevDesc, prevBody } = fields;
    if (!prevUpdated || prevDesc === undefined || prevBody === undefined) return undefined;
    try {
        return { body: JSON.parse(prevBody) as string, description: JSON.parse(prevDesc) as string, updatedAt: prevUpdated };
    } catch {
        return undefined;
    }
};

const readList = (text: string | undefined): string[] | undefined => text?.split(',').map(part => part.trim()).filter(Boolean);
const readOneOf = <T extends string>(value: string | undefined, ...allowed: T[]): T | undefined => allowed.find(v => v === value);

/** The fact without the fields that are missing. */
const withoutEmpty = (fact: ProfileMemoryEntry): ProfileMemoryEntry =>
    Object.fromEntries(Object.entries(fact).filter(([, value]) => value !== undefined)) as unknown as ProfileMemoryEntry;

/** Null when the file is not a fact, or when its slug, kind, description or body is missing. */
export const parseFact = (content: string): ProfileMemoryEntry | null => {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match) return null;
    const fields: Record<string, string | undefined> = {};
    for (const line of match[1].split('\n')) {
        const field = line.match(/^([a-zA-Z]+):\s*(.*)$/);
        if (field) fields[field[1]] = field[2].trim() || undefined;
    }
    const { slug, description, created = '' } = fields;
    const kind = normalizeKind(fields.kind);
    const body = content.slice(match[0].length).replace(/^\n/, '').replace(/\n$/, '');
    if (fields.schema !== SCHEMA || !slug || !description || !kind || !body) return null;
    const version = Number.parseInt(fields.version ?? '', 10);
    return withoutEmpty({
        slug,
        description,
        kind,
        body,
        createdAt: created,
        updatedAt: fields.updated ?? created,
        version: version > 0 ? version : undefined,
        title: fields.title,
        source: fields.source as ProfileMemoryEntry['source'],
        author: readOneOf(fields.author, 'trader', 'model'),
        tag: readOneOf(fields.tag, 'stated', 'observed', 'inferred'),
        subject: normalizeSubject(fields.subject) ?? undefined,
        section: fields.section,
        sensitive: fields.sensitive === 'true' ? true : undefined,
        aliases: readList(fields.aliases),
        sourceSession: fields.session,
        sourceTurnId: fields.turn,
        deletedAt: fields.deleted,
        deletedBy: readOneOf(fields.deletedBy, 'trader', 'model'),
        validFrom: fields.validFrom,
        invalidatedAt: fields.invalidatedAt,
        supersededBy: fields.supersededBy,
        invalidatedBy: readOneOf(fields.invalidatedBy, 'trader', 'model', 'consolidation'),
        derivedFrom: readList(fields.derived),
        previous: readPrevious(fields),
    });
};
