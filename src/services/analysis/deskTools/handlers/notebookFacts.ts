import { getActiveUsername } from '../../../../utils/activeUser';
import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { explicitlyRequestedDelete, filterMemoryWrite } from '../../../../utils/memoryWriteFilters';
import { rememberWithConsolidation } from '../../../learning/facts/consolidateFacts';
import { normalizeKind, slugify, subjectOf, type ProfileMemoryEntry } from '../../../learning/facts/fact';
import { memorySectionOf } from '../../../learning/facts/factSections';
import { flushProfileMemoryWrites } from '../../../learning/facts/factStore';
import { getProfileMemory, listProfileMemories } from '../../../learning/facts/readFacts';
import { findSimilarMemory, searchProfileMemories } from '../../../learning/facts/searchFacts';
import { forgetProfileMemory, updateProfileMemory } from '../../../learning/facts/writeFacts';
import { asString } from '../internal';
import { seatAllows } from '../seatGrant';
import { rejectedResult } from '../toolResults';
import type { DeskToolBody, DeskToolCall, DeskToolHandler, DeskToolResult } from '../types';
import { readFactEdit, readNewFact, requestedLimit, requestedSlugs, storedFact } from './memoryArgs';

/** The memory tools for the active profile's facts, which are files in its notebook. */

const refuse = (call: DeskToolCall, why: string): DeskToolResult => rejectedResult(call, `${call.name} rejected: ${why}`);

const json = (value: object): DeskToolBody => ({ content: JSON.stringify(value) });

/** Writes answer before they are on disk. Wait for the disk before telling the model that something was saved. */
const waitForDisk = async (): Promise<{ ok: boolean; because: string }> => {
    const { ok, error } = await flushProfileMemoryWrites();
    return { ok, because: error ? ` (${error})` : '' };
};

export const rememberInNotebook: DeskToolHandler = async (call, context) => {
    const read = readNewFact(call, context);
    if (!read.ok) return refuse(call, read.error);
    const { fact } = read;
    const username = getActiveUsername();
    const slug = fact.slug ?? slugify(fact.title ?? fact.description);

    const similar = getProfileMemory(slug, username) ? null : findSimilarMemory(fact, username);
    if (similar) {
        return refuse(call, `"${similar.slug}" already covers this (${similar.reason}, score ${similar.score}). `
            + `Call memory_update on "${similar.slug}" with the changed text — ${similar.description}`);
    }
    const { refused, sensitive } = filterMemoryWrite(`${fact.description}\n${fact.body}`);
    if (refused) return refuse(call, refused);
    if (sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
        return refuse(call, 'this is a sensitive-category fact (health/finances/identity) and the sensitive-memory setting is off');
    }

    const saved = await rememberWithConsolidation(
        { ...fact, slug, source: 'model', author: 'model', tag: 'stated', sensitive: sensitive || undefined },
        { username },
    );
    if (!saved.ok) return refuse(call, saved.error);
    const { result, consolidation } = saved;
    if (result.conflict) {
        return json({
            saved: false,
            conflict: true,
            ...storedFact(result.current),
            note: 'Version conflict — merge your update into this content and call remember again with if_version set to the number above.',
        });
    }
    const disk = await waitForDisk();
    if (result.persisted === false || !disk.ok) {
        const because = result.error ? ` (${result.error})` : disk.because;
        return refuse(call, `the fact did not reach storage${because}. Nothing was saved.`);
    }
    const { entry, created } = result;
    return json({
        saved: true,
        slug: entry.slug,
        kind: entry.kind,
        created,
        version: entry.version ?? 1,
        note: created
            ? 'New memory saved — its index line now rides every future prompt.'
            : `Existing memory "${entry.slug}" UPDATED in place (no duplicate created).`,
        ...(consolidation ? { consolidation } : {}),
    });
};

const searchNotebook = ({ arguments: args }: DeskToolCall, slugs: string[]): string => {
    const query = asString(args.query);
    const section = asString(args.section);
    const kind = asString(args.kind);
    const includeBody = args.include_body === true || slugs.includes('all');
    const hits = searchProfileMemories({
        query,
        section: section || undefined,
        kind: normalizeKind(kind) ?? undefined,
        limit: requestedLimit(args.limit),
        includeRestricted: false,
    });
    if (hits.length === 0) {
        return query
            ? `No memory matches "${query}". Try a broader query, or memory_read with no arguments for the full index.`
            : 'No memories stored yet.';
    }
    const rows = hits.map(({ entry, matchedIn }) => [
        `### ${entry.slug}`,
        `title: ${entry.title ?? '(none)'} · section: ${memorySectionOf(entry)} · kind: ${entry.kind} · updated: ${entry.updatedAt} · version: ${entry.version ?? 1}`,
        `_${entry.description}_`,
        ...(matchedIn.length ? [`matched in: ${matchedIn.join(', ')}`] : []),
        ...(includeBody ? ['', entry.body] : []),
    ].join('\n'));
    return [
        `${hits.length} ${hits.length === 1 ? 'entry' : 'entries'}${query ? ` for "${query}"` : ''}${section ? ` in ${section}` : ''}${kind ? ` · kind ${kind}` : ''}:`,
        rows.join('\n\n'),
        includeBody ? '' : 'Bodies omitted — call memory_read with slugs to pull one, or pass include_body.',
        'To edit one, call memory_update with its slug and the version shown above.',
    ].filter(Boolean).join('\n');
};

const fullFact = (entry: ProfileMemoryEntry): string => [
    `### [${entry.kind}] ${entry.slug}`,
    `_${entry.description}_`,
    `subject: ${subjectOf(entry)} · tag: ${entry.tag ?? 'stated'}${entry.sourceSession ? ` · written in session ${entry.sourceSession}` : ''}`,
    '',
    entry.body,
].join('\n');

const sensitiveLeftOut = (count: number): string =>
    `${count} sensitive entr${count === 1 ? 'y is' : 'ies are'} not included in a bulk read. Read one by slug only when the trader raises it.`;

export const readNotebook: DeskToolHandler = async (call, context) => {
    const { name, arguments: args } = call;
    const slugs = requestedSlugs(args.slugs);
    const byName = slugs.length > 0 && !slugs.includes('all');
    const searches = [args.query, args.section, args.kind].some(value => asString(value));
    if (searches || (!byName && name === 'memory_read')) return { content: searchNotebook(call, slugs) };

    // Prompts never list a sensitive fact, so a model that names one got the name from the trader. A seat that can't write
    // works on its own, without the trader, and never gets one.
    const mayReadSensitive = seatAllows(context.allowedTools, 'remember');
    const all = listProfileMemories();
    const found = byName
        ? slugs.map(slug => getProfileMemory(slug)).filter(entry => !!entry).filter(entry => mayReadSensitive || !entry.sensitive)
        : all.filter(entry => !entry.sensitive);
    if (found.length === 0) {
        return { content: 'No matching memories. The index lists what exists; "all" returns every entry.' };
    }
    const leftOut = byName ? 0 : all.length - found.length;
    return { content: [...found.map(fullFact), ...(leftOut > 0 ? [sensitiveLeftOut(leftOut)] : [])].join('\n\n') };
};

export const editNotebookFact: DeskToolHandler = async (call, context) => {
    const read = readFactEdit(call, context);
    if (!read.ok) return refuse(call, read.error);
    const result = updateProfileMemory(read.edit, getActiveUsername());
    if (!result.ok) {
        const { reason, current } = result;
        if (!current) return refuse(call, reason);
        return json({
            saved: false,
            conflict: /version conflict/.test(reason),
            ...storedFact(current),
            note: `${reason}. Merge your change into this content and call memory_update again with if_version set to the number above.`,
        });
    }
    const disk = await waitForDisk();
    if (!disk.ok) return refuse(call, `the edit did not reach storage${disk.because}. The row is unchanged on disk.`);
    const { entry, mode, previous } = result;
    return json({
        saved: true,
        slug: entry.slug,
        mode,
        version: entry.version ?? 1,
        ...(previous ? { previous_body: previous.body, previous_updated_at: previous.updatedAt } : {}),
        note: 'Updated in place — the audit trail keeps the previous value and the version.',
    });
};

export const forgetNotebookFact: DeskToolHandler = async (call, context) => {
    const username = getActiveUsername();
    const slug = asString(call.arguments.slug);
    const entry = slug ? getProfileMemory(slug, username) : undefined;
    if (!entry) return refuse(call, `no memory with slug "${slug}". Check the index for the exact slug.`);

    const byModel = entry.source === 'model' || entry.source === 'auto' || entry.author === 'model';
    if (!byModel && !explicitlyRequestedDelete(context.lastUserMessage, slug, entry.description)) {
        return refuse(call, `the trader did not ask to delete "${slug}" in this turn. Leave it, or ask them to say which memory to forget.`);
    }
    const { gone, removed, carried, undoUntil } = forgetProfileMemory(slug, username, 'model');
    if (!gone) return refuse(call, `"${slug}" could not be removed.`);
    const disk = await waitForDisk();
    if (!disk.ok) return refuse(call, `the deletion did not reach storage${disk.because}. The row is still on disk.`);

    // Facts that came from this one, or were merged into it, are lost too. The trader has to hear that.
    const alsoRemoved = removed.slice(1);
    return json({
        removed: true,
        slug,
        ...(alsoRemoved.length > 0 ? { alsoRemoved } : {}),
        ...(carried.length > 0 ? { itAlsoCarried: carried } : {}),
        undoUntil,
        note: 'Soft-deleted — gone from every future index; restorable in Settings → Assistant memory for 30 days.',
    });
};
