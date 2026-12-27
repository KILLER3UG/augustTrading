/**
 * Saves a fact that needs a model first: one that is too long is made shorter, and on request the oldest facts are merged into
 * one. When the model cannot do it, nothing is saved. A fact is never just cut off, because the trader would not notice.
 */

import { filterMemoryWrite } from '../../../utils/memoryWriteFilters';
import { pickActiveModelConfig } from '../../infrastructure/ActiveModelConfig';
import { getReadyProviders, loadProviderConfigs } from '../../infrastructure/ProviderConfigService';
import { getQuickResponse } from '../../providers/GenericProviderService';
import { PROFILE_MEMORY_MAX_BODY_CHARS, normalizeKind, slugify, type ProfileMemoryEntry } from './fact';
import { listProfileMemories } from './readFacts';
import { rememberProfileMemory, retireMergedMemory, type RememberInput, type RememberResult } from './writeFacts';

const MAX_MERGED = 5;
const TARGET_CHARS = PROFILE_MEMORY_MAX_BODY_CHARS - 100;

type Complete = (prompt: string) => Promise<string>;

interface ConsolidationInput extends Omit<RememberInput, 'derivedFrom'> {
    /** Also merge the oldest facts, when this one is new. */
    forceMerge?: boolean;
}

interface ConsolidationOutcome {
    /** The facts that were merged into another one. */
    removed: string[];
    /** The fact they were merged into. */
    merged?: string;
    compressed?: boolean;
}

type RememberWithConsolidationResult =
    | { ok: true; result: RememberResult; consolidation?: ConsolidationOutcome }
    | { ok: false; error: string };

/** Stops the save. The message goes to whoever asked for it. */
class NotSaved extends Error {}

const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** Asks the model that the trader picked in the chat, or else the first one that is ready. */
const findModel = async (): Promise<Complete | null> => {
    const providers = await loadProviderConfigs();
    const config = await pickActiveModelConfig() ?? getReadyProviders(providers)[0];
    return config
        ? prompt => getQuickResponse(
            config,
            prompt,
            'You maintain a trader\'s durable collaboration memory. Preserve durable facts exactly; never invent. Output only what the prompt asks for.',
            { maxTokens: 1200, jsonMode: true, temperature: 0.2 },
        )
        : null;
};

const mergePrompt = (facts: ProfileMemoryEntry[]): string => [
    'Merge the OLDEST facts below into ONE compact memory entry. Preserve every durable detail: names, dates, preferences, corrections, and why/how notes. Do not invent or generalise away specifics.',
    'Output ONLY JSON: {"description":"one line (<=140 chars) saying WHEN it matters","body":"the merged fact (<=1800 chars)","kind":"user|feedback|project|reference"}.',
    'Facts:',
    ...facts.map(f => `- [${f.slug}] (${f.kind}) ${f.description}\n${f.body}`),
].join('\n');

const compressPrompt = (body: string): string => [
    `Compress the fact below to at most ${TARGET_CHARS} characters. Keep every durable detail (names, dates, preferences, corrections); drop repetition and prose, not facts. Output ONLY the compressed body text.`,
    'Fact:',
    body,
].join('\n');

const compress = async (body: string, complete: Complete): Promise<string> => {
    let shorter: string;
    try {
        shorter = (await complete(compressPrompt(body.trim()))).trim();
    } catch (e) {
        throw new NotSaved(`compression failed: ${errorText(e)}`);
    }
    if (!shorter || shorter.length > PROFILE_MEMORY_MAX_BODY_CHARS) {
        throw new NotSaved('the consolidation model did not return a usable compressed fact');
    }
    return shorter;
};

const readMerged = (answer: string): { description: string; body: string; kind: unknown } | null => {
    try {
        const { description, body, kind } = JSON.parse(answer.match(/\{[\s\S]*\}/)?.[0] ?? '{}') as Record<string, unknown>;
        return typeof description === 'string' && description.trim() && typeof body === 'string' && body.trim()
            && body.trim().length <= PROFILE_MEMORY_MAX_BODY_CHARS
            ? { description: description.trim(), body: body.trim(), kind }
            : null;
    } catch {
        return null;
    }
};

/** Merges the oldest facts into the first of them. Private facts are never merged, or sent to a model. */
const mergeOldest = async (
    facts: ProfileMemoryEntry[], input: ConsolidationInput, complete: Complete, username?: string,
): Promise<ConsolidationOutcome> => {
    const oldest = facts.filter(f => !f.sensitive).slice(0, MAX_MERGED);
    if (oldest.length < 2) {
        throw new NotSaved('the memory is full of sensitive facts that cannot be consolidated automatically; delete one first');
    }
    let answer: string;
    try {
        answer = await complete(mergePrompt(oldest));
    } catch (e) {
        throw new NotSaved(`consolidation failed: ${errorText(e)}`);
    }
    const merged = readMerged(answer);
    if (!merged) throw new NotSaved('the consolidation model did not return a usable merged fact');
    const { description, body } = merged;
    const { refused } = filterMemoryWrite(`${description}\n${body}`);
    if (refused) throw new NotSaved(`the merged fact cannot be stored: ${refused}`);
    const [first, ...rest] = oldest;
    const others = rest.map(f => f.slug);
    const saved = rememberProfileMemory({
        slug: first.slug,
        description,
        kind: normalizeKind(merged.kind) ?? first.kind,
        body,
        source: 'auto',
        tag: 'inferred',
        aliases: [...new Set([...(first.aliases ?? []), ...(input.aliases ?? [])])],
        subject: input.subject ?? first.subject,
        sourceSession: input.sourceSession ?? first.sourceSession,
        derivedFrom: [...(first.derivedFrom ?? []), ...others].filter(slug => slug !== first.slug),
    }, username);
    if (saved.conflict || saved.persisted === false) {
        throw new NotSaved('the merged memory could not be stored; nothing was deleted');
    }
    return { merged: first.slug, removed: others.filter(slug => retireMergedMemory(slug, first.slug, username)) };
};

/** Saves a fact. `ok: false` means that it was not saved. `deps.complete` is for tests. */
export const rememberWithConsolidation = async (
    input: ConsolidationInput, deps: { complete?: Complete; username?: string } = {},
): Promise<RememberWithConsolidationResult> => {
    const { username } = deps;
    const slug = slugify(input.slug?.trim() || input.name || input.description);
    const facts = listProfileMemories(username);
    const existing = facts.find(f => f.slug === slug);
    const isStale = !!existing && typeof input.ifVersion === 'number' && (existing.version ?? 1) !== input.ifVersion;
    const isTooLong = input.body.trim().length > PROFILE_MEMORY_MAX_BODY_CHARS;
    const isMerge = input.forceMerge === true && !existing;
    // A stale one is refused by the save itself, so no model is asked for it.
    if (isStale || (!isTooLong && !isMerge)) return { ok: true, result: rememberProfileMemory({ ...input, slug }, username) };

    const complete = deps.complete ?? await findModel();
    if (!complete) return { ok: false, error: 'the fact is too long to store as written and no model is available to compress it' };
    try {
        const body = isTooLong ? await compress(input.body, complete) : input.body;
        const outcome = isMerge ? await mergeOldest(facts, input, complete, username) : { removed: [] };
        const result = rememberProfileMemory({ ...input, slug, body }, username);
        return { ok: true, result, consolidation: { ...outcome, compressed: isTooLong } };
    } catch (e) {
        if (e instanceof NotSaved) return { ok: false, error: e.message };
        throw e;
    }
};
