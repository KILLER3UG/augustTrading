import { untrustedFactIsProvable, verifyMemoryProvenance } from '../../../../utils/memoryWriteFilters';
import { normalizeKind, normalizeSubject, type ProfileMemoryEntry } from '../../../learning/facts/fact';
import { asString } from '../internal';
import type { DeskToolCall, DeskToolContext } from '../types';

/** What the memory tools read from a call. The checks here hold for every memory: the active profile's, another's, or the shared one. */

type Refused = { ok: false; error: string };

const optionalText = (value: unknown): string | undefined => asString(value) || undefined;

const aliasesFrom = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.map(String).slice(0, 8) : undefined;

export const requestedSlugs = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];

export const requestedLimit = (value: unknown): number | undefined =>
    Number.isFinite(Number(value)) ? Number(value) : undefined;

const factFrom = (call: DeskToolCall, context: DeskToolContext) => {
    const { arguments: args } = call;
    return {
        slug: optionalText(args.slug),
        title: optionalText(args.title) ?? optionalText(args.name),
        description: asString(args.description),
        body: asString(args.body),
        aliases: aliasesFrom(args.aliases),
        subject: normalizeSubject(args.subject) ?? undefined,
        section: optionalText(args.section),
        ifVersion: typeof args.if_version === 'number' ? args.if_version : undefined,
        sourceSession: context.sessionId ?? undefined,
        sourceTurnId: call.id,
    };
};

type NewFact = ReturnType<typeof factFrom> & { kind: ProfileMemoryEntry['kind'] };

/**
 * A fact to save, refused when the trader can't have said it. Models may only save what the trader stated: a quote has to be in
 * the trader's message, and after a web page or a tool made by a model was read, the fact has to be in the trader's words.
 */
export const readNewFact = (call: DeskToolCall, context: DeskToolContext): { ok: true; fact: NewFact } | Refused => {
    const refuse = (error = 'the source of the fact could not be checked'): Refused => ({ ok: false, error });
    const kind = normalizeKind(call.arguments.kind);
    if (!kind) return refuse('kind must be user | feedback | project | reference');
    const fact = factFrom(call, context);
    if (!fact.description || !fact.body) return refuse('description and body are both required');

    const tag = asString(call.arguments.tag).toLowerCase();
    if (tag && tag !== 'stated') {
        return refuse(`the chat agent may only write tag "stated", not "${tag}" — observed/inferred facts belong to system paths`);
    }
    const quoted = verifyMemoryProvenance(asString(call.arguments.quote), context.lastUserMessage);
    if (!quoted.ok) return refuse(quoted.reason);
    if (context.untrustedSeen) {
        // The description only. A body often repeats words of the trader's question, so it would pass for a fact from the page.
        const provable = untrustedFactIsProvable(fact.description, context.lastUserMessage);
        if (!provable.ok) return refuse(provable.reason);
    }
    return { ok: true, fact: { ...fact, kind } };
};

const EDIT_MODES = ['replace', 'append', 'patch'] as const;

const editFrom = (args: DeskToolCall['arguments']) => ({
    body: optionalText(args.body),
    oldStr: optionalText(args.old_str),
    newStr: typeof args.new_str === 'string' ? args.new_str : undefined,
    title: optionalText(args.title),
    description: optionalText(args.description),
    aliases: aliasesFrom(args.aliases),
    section: optionalText(args.section),
});

type FactEdit = ReturnType<typeof editFrom> & { slug: string; mode: typeof EDIT_MODES[number]; ifVersion: number };

/** A change to a saved fact. It needs the version that was read, so that a change made since then isn't overwritten. */
export const readFactEdit = (
    { arguments: args }: DeskToolCall,
    context: DeskToolContext,
): { ok: true; edit: FactEdit } | Refused => {
    const slug = asString(args.slug);
    const mode = EDIT_MODES.find(m => m === asString(args.mode));
    if (!slug) return { ok: false, error: '`slug` is required — read the row first with memory_read.' };
    if (!mode) return { ok: false, error: '`mode` must be replace | append | patch.' };
    if (typeof args.if_version !== 'number') {
        return { ok: false, error: '`if_version` is required — call memory_read for this slug and pass the version it shows, so a concurrent edit is not overwritten blind.' };
    }
    // An edit that only changes the title or the labels has no such text and needs no check.
    const newText = [args.description, args.body, args.new_str].map(text => asString(text)).filter(Boolean).join(' ');
    if (context.untrustedSeen && newText) {
        const provable = untrustedFactIsProvable(newText, context.lastUserMessage);
        if (!provable.ok) return { ok: false, error: provable.reason ?? 'the source of the change could not be checked' };
    }
    return { ok: true, edit: { ...editFrom(args), slug, mode, ifVersion: args.if_version } };
};

/** The saved fact, for a model whose write was refused because it had changed. It merges and tries again. */
export const storedFact = (entry: ProfileMemoryEntry) => ({
    slug: entry.slug,
    if_version: entry.version ?? 1,
    current_description: entry.description,
    current_body: entry.body,
});
