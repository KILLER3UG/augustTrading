import type { ProfileMemoryEntry } from '../../../learning/facts/fact';
import { normalizeKind } from '../../../learning/facts/fact';
import { addScopedMemory, deleteScopedMemory, updateScopedMemory } from '../../../learning/sharedMemory/changeMemories';
import { formatScopedMemoryRead } from '../../../learning/sharedMemory/formatMemories';
import type { MemoryScope } from '../../../learning/sharedMemory/memoryTarget';
import { asString } from '../internal';
import { seatAllows } from '../seatGrant';
import { rejectedResult } from '../toolResults';
import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { readFactEdit, readNewFact, requestedLimit, requestedSlugs, storedFact } from './memoryArgs';
import type { MemoryStore } from './memoryTargets';

/** The memory tools for the memory shared by all profiles, and for the facts of a profile that isn't the active one. */

type StoreTool<Scope extends MemoryScope = 'profile' | 'global'> = (
    call: DeskToolCall,
    context: DeskToolContext,
    store: MemoryStore<Scope>,
) => Promise<DeskToolResult | DeskToolBody>;

const refuse = (call: DeskToolCall, why: string): DeskToolResult => rejectedResult(call, `${call.name} rejected: ${why}`);

const json = (value: object): DeskToolBody => ({ content: JSON.stringify(value) });

/** Every answer says which memory it is about, since the model did not work on the usual one. */
const labelOf = ({ scope, profile }: MemoryStore) => ({ scope, profile: scope === 'global' ? 'global' : profile });

const changedMeanwhile = (store: MemoryStore, current: ProfileMemoryEntry, conflict: boolean) =>
    ({ saved: false, conflict, ...labelOf(store), ...storedFact(current) });

export const readStore: StoreTool<MemoryScope> = async ({ arguments: args }, context, { scope, profile }) => ({
    content: await formatScopedMemoryRead({
        scope,
        profile,
        query: asString(args.query) || undefined,
        section: asString(args.section) || undefined,
        kind: normalizeKind(asString(args.kind)) ?? undefined,
        slugs: requestedSlugs(args.slugs),
        limit: requestedLimit(args.limit),
        includeBody: args.include_body === true,
        unattended: !seatAllows(context.allowedTools, 'remember'),
    }),
});

export const rememberInStore: StoreTool = async (call, context, store) => {
    const read = readNewFact(call, context);
    if (!read.ok) return refuse(call, read.error);
    const saved = await addScopedMemory(store, read.fact);
    if (!saved.ok) {
        return saved.conflict ? json(changedMeanwhile(store, saved.conflict, true)) : refuse(call, saved.error);
    }
    const { entry, created } = saved;
    return json({
        saved: true,
        ...labelOf(store),
        slug: entry.slug,
        kind: entry.kind,
        created,
        version: entry.version ?? 1,
        note: store.scope === 'global'
            ? 'Saved to global memory (shared across all profiles).'
            : `Saved to profile "${store.profile}" memory.`,
    });
};

export const editStoredFact: StoreTool = async (call, context, store) => {
    const read = readFactEdit(call, context);
    if (!read.ok) return refuse(call, read.error);
    const saved = await updateScopedMemory(store, read.edit);
    if (!saved.ok) {
        return saved.current
            ? json({ ...changedMeanwhile(store, saved.current, /version conflict/.test(saved.error)), note: saved.error })
            : refuse(call, saved.error);
    }
    return json({ saved: true, ...labelOf(store), slug: saved.entry.slug, mode: saved.mode, version: saved.entry.version ?? 1 });
};

export const forgetStoredFact: StoreTool = async (call, context, store) => {
    const slug = asString(call.arguments.slug);
    if (!slug) return refuse(call, 'slug is required');
    const deleted = await deleteScopedMemory(store, slug, { lastUserMessage: context.lastUserMessage });
    return deleted.ok ? json({ removed: true, ...labelOf(store), slug: deleted.slug }) : refuse(call, deleted.error);
};
