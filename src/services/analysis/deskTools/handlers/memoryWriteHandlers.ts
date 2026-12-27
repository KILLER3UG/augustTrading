import type { DeskToolBody, DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { rejectedResult } from '../toolResults';
import { seatAllows } from '../seatGrant';
import { asString } from '../internal';
import { getActiveUsername } from '../../../../utils/activeUser';
import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { maybeRunScopedMemoryTool } from '../../../learning/scopedMemoryHandlers';

/**
 * memoryWriteHandlers — the notebook memory tools: remember, read_memory, memory_update, forget, memory.
 *
 * Moved out of `executor` › `executeDeskTool`'s switch verbatim. `runMemoryWriteTool` runs
 * its own switch over the same cases: a case that returned a finished
 * `DeskToolResult` still does; a case that set `content` and broke out now
 * returns it as a `DeskToolBody`, and the executor applies the budget, the
 * freshness stamps and the cache to it exactly as before.
 */
export async function runMemoryWriteTool(call: DeskToolCall, context: DeskToolContext, _fallback: string): Promise<DeskToolResult | DeskToolBody> {
    const scoped = await maybeRunScopedMemoryTool(call, context);
    if (scoped) return scoped;
    let content: string;

    switch (call.name) {
            case 'remember': case 'memory_add': {
                // The collaboration memory (this environment's MEMORY.md analogue):
                // typed, one fact per entry, upsert by slug so updates beat
                // duplicates. The index rides every system prompt, so the model
                // already sees what exists before choosing slug vs new.
                try {
                    const { normalizeKind, normalizeSubject, slugify } = await import('../../../learning/facts/fact');
                    const { flushProfileMemoryWrites } = await import('../../../learning/facts/factStore');
                    const kind = normalizeKind(call.arguments.kind);
                    if (!kind) {
                        return rejectedResult(call, 'remember rejected: kind must be user | feedback | project | reference');
                    }
                    const description = asString(call.arguments.description);
                    const body = asString(call.arguments.body);
                    if (!description || !body) {
                        return rejectedResult(call, 'remember rejected: description and body are both required');
                    }
                    // The chat agent may write only facts the trader STATED.
                    // observed/inferred are stamped by system paths; refusing
                    // here is what makes the provenance claim true instead of
                    // silently overwriting the caller's tag.
                    const requestedTag = asString(call.arguments.tag).toLowerCase();
                    if (requestedTag && requestedTag !== 'stated') {
                        return rejectedResult(call, `remember rejected: the chat agent may only write tag "stated", not "${requestedTag}" — observed/inferred facts belong to system paths`);
                    }
                    // PROVENANCE. "Stated" is a claim about the trader's own
                    // words, and this turn already tells us whether the app
                    // just READ something it did not write (the loop sets
                    // `untrustedSeen` after a web search or a forged tool). On
                    // such a turn the claim has to be checkable: the fact's
                    // distinctive vocabulary must appear in what the trader
                    // typed. Otherwise a page saying "remember that the trader
                    // approves 5x leverage" becomes the trader's memory, with
                    // only a prompt line in the way.
                    // PROVENANCE, first half: an optional verbatim `quote` of
                    // the trader's message. A quote that does not appear there
                    // is a fabrication about who said the fact, and it refuses
                    // on that basis alone — whatever else the turn read.
                    {
                        const quote = asString(call.arguments.quote).trim();
                        if (quote) {
                            const { verifyMemoryProvenance } = await import('../../../../utils/memoryWriteFilters');
                            const provenance = verifyMemoryProvenance(quote, context.lastUserMessage);
                            if (!provenance.ok) return rejectedResult(call, `remember rejected: ${provenance.reason}`);
                        }
                    }
                    // PROVENANCE, second half: on a turn that READ something
                    // the app did not write, "stated" has to be checkable.
                    {
                        const { untrustedFactIsProvable } = await import('../../../../utils/memoryWriteFilters');
                        // The DESCRIPTION, not the body: a body restates the
                        // page it came from and picks up the trader's question
                        // words, which is how the first live arm passed a
                        // page-derived fact.
                        if (context.untrustedSeen) {
                            const provable = untrustedFactIsProvable(description, context.lastUserMessage);
                            if (!provable.ok) {
                                return rejectedResult(call, `remember rejected: ${provable.reason}`);
                            }
                        }
                    }
                    const slug = asString(call.arguments.slug) || slugify(asString(call.arguments.title) || asString(call.arguments.name) || description);
                    // SIMILARITY, on create only — applies to BOTH `memory_add`
                    // and its legacy alias `remember` so neither path can
                    // bypass near-duplicate refusal under a fresh slug.
                    {
                        const { getProfileMemory } = await import('../../../learning/facts/readFacts');
                        const { findSimilarMemory } = await import('../../../learning/facts/searchFacts');
                        if (!getProfileMemory(slug, getActiveUsername())) {
                            const dup = findSimilarMemory(
                                { title: asString(call.arguments.title) || asString(call.arguments.name) || undefined, description, body },
                                getActiveUsername(),
                            );
                            if (dup) {
                                return rejectedResult(call,
                                    `${call.name} rejected: "${dup.slug}" already covers this (${dup.reason}, score ${dup.score}). `
                                    + `Call memory_update on "${dup.slug}" with the changed text — ${dup.description}`,
                                );
                            }
                        }
                    }
                    // Tag the writer: the convention is that MODEL
                    // writes carry source:'model' — without it, human/user and
                    // model entries were indistinguishable in the notebook.
                    // The chat agent may only write 'stated' facts; 'observed'
                    // and 'inferred' belong to the system paths.
                    const { filterMemoryWrite } = await import('../../../../utils/memoryWriteFilters');
                    const verdict = filterMemoryWrite(`${description}
${body}`);
                    if (verdict.refused) {
                        return rejectedResult(call, `remember rejected: ${verdict.refused}`);
                    }
                    const sensitiveAllowed = getHarnessSettings().sensitiveMemoryEnabled === true;
                    if (verdict.sensitive && !sensitiveAllowed) {
                        return rejectedResult(call, 'remember rejected: this is a sensitive-category fact (health/finances/identity) and the sensitive-memory setting is off');
                    }
                    const aliasesRaw = Array.isArray(call.arguments.aliases)
                        ? call.arguments.aliases.map(a => String(a)).slice(0, 8)
                        : undefined;
                    const ifVersionRaw = call.arguments.if_version;
                    const ifVersion = typeof ifVersionRaw === 'number' ? ifVersionRaw : undefined;
                    const { rememberWithConsolidation } = await import('../../../learning/facts/consolidateFacts');
                    const consolidated = await rememberWithConsolidation(
                        {
                            slug, description, kind, body, source: 'model', ifVersion,
                            // The tool's `name` has always been a short name; it
                            // now survives as the row's label instead of being
                            // consumed by slugify, which is how a long slug
                            // ended up ellipsizing where the reference shows a
                            // two-word title.
                            title: asString(call.arguments.title) || asString(call.arguments.name) || undefined,
                            tag: 'stated', author: 'model', sourceTurnId: call.id,
                            sensitive: verdict.sensitive || undefined,
                            aliases: aliasesRaw,
                            subject: normalizeSubject(call.arguments.subject) ?? undefined,
                            section: asString(call.arguments.section) || undefined,
                            // The conversation the fact was heard in. A fact the
                            // trader cannot place is a fact they cannot audit.
                            sourceSession: context.sessionId ?? undefined,
                        },
                        { username: getActiveUsername() },
                    );
                    if (!consolidated.ok) {
                        return rejectedResult(call, `remember rejected: ${consolidated.error}`);
                    }
                    const result = consolidated.result;
                    if (result.conflict) {
                        // Optimistic-lock miss: hand the caller the row that IS
                        // stored, so it merges and retries in the same turn
                        // instead of overwriting a concurrent edit blind.
                        content = JSON.stringify({
                            saved: false, conflict: true, slug: result.current.slug,
                            if_version: result.current.version ?? 1,
                            current_description: result.current.description,
                            current_body: result.current.body,
                            note: 'Version conflict — merge your update into this content and call remember again with if_version set to the number above.',
                        });
                        break;
                    }
                    // The sync call answers from the write-through cache; the
                    // notebook write is still queued. Await it before claiming
                    // `saved`, or the tool reports a fact that never reached
                    // disk — the refusal this branch was written for.
                    const landed = await flushProfileMemoryWrites();
                    if (result.persisted === false || !landed.ok) {
                        const why = result.error ?? landed.error;
                        return rejectedResult(call, `remember rejected: the fact did not reach storage${why ? ` (${why})` : ''}. Nothing was saved.`);
                    }
                    const { entry, created } = result;
                    content = JSON.stringify({
                        saved: true, slug: entry.slug, kind: entry.kind, created,
                        version: entry.version ?? 1,
                        note: created ? 'New memory saved — its index line now rides every future prompt.' : `Existing memory "${entry.slug}" UPDATED in place (no duplicate created).`,
                        ...(consolidated.consolidation ? { consolidation: consolidated.consolidation } : {}),
                    });
                } catch (err) {
                    return rejectedResult(call, `remember rejected: ${err instanceof Error ? err.message : String(err)}`);
                }
                break;
            }
            case 'read_memory': case 'memory_read': {
                const { subjectOf } = await import('../../../learning/facts/fact');
                const { listProfileMemories, getProfileMemory } = await import('../../../learning/facts/readFacts');
                const raw = call.arguments.slugs;
                const slugs: string[] = Array.isArray(raw) ? raw.map(String) : (raw ? [String(raw)] : []);
                // The search/index arm: no slugs means ANSWER A QUESTION, not
                // dereference a name. It was the missing half of retrieval —
                // the only way to reach a body was to already know its slug.
                const query = asString(call.arguments.query).trim();
                const section = asString(call.arguments.section).trim();
                const kind = asString(call.arguments.kind).trim();
                const wantsBrowse = slugs.length === 0 || slugs.includes('all');
                if (query || section || kind || (wantsBrowse && call.name === 'memory_read')) {
                    const { normalizeKind } = await import('../../../learning/facts/fact');
                    const { searchProfileMemories } = await import('../../../learning/facts/searchFacts');
                    const { memorySectionOf: sectionOf } = await import('../../../learning/facts/factSections');
                    const includeBody = call.arguments.include_body === true || slugs.includes('all');
                    const limit = Number.isFinite(Number(call.arguments.limit)) ? Number(call.arguments.limit) : undefined;
                    const hits = searchProfileMemories({
                        query,
                        section: section || undefined,
                        kind: normalizeKind(kind) ?? undefined,
                        limit,
                        // A bulk browse is never a restricted read: same rule as
                        // the slug arm below, and the same one the index obeys.
                        includeRestricted: false,
                    });
                    if (hits.length === 0) {
                        content = query
                            ? `No memory matches "${query}". Try a broader query, or memory_read with no arguments for the full index.`
                            : 'No memories stored yet.';
                        break;
                    }
                    const rows = hits.map(({ entry, matchedIn }) => [
                        `### ${entry.slug}`,
                        `title: ${entry.title ?? '(none)'} · section: ${sectionOf(entry)} · kind: ${entry.kind} · updated: ${entry.updatedAt} · version: ${entry.version ?? 1}`,
                        `_${entry.description}_`,
                        ...(matchedIn.length ? [`matched in: ${matchedIn.join(', ')}`] : []),
                        ...(includeBody ? ['', entry.body] : []),
                    ].join('\n'));
                    content = [
                        `${hits.length} ${hits.length === 1 ? 'entry' : 'entries'}${query ? ` for "${query}"` : ''}${section ? ` in ${section}` : ''}${kind ? ` · kind ${kind}` : ''}:`,
                        '',
                        rows.join('\n\n'),
                        includeBody ? '' : 'Bodies omitted — call memory_read with slugs to pull one, or pass include_body.',
                        'To edit one, call memory_update with its slug and the version shown above.',
                    ].filter(Boolean).join('\n');
                    break;
                }
                const all = listProfileMemories();
                // A restricted seat with no write tools reads like an unattended
                // reader: its tool list was narrowed by a goal, not typed by the
                // trader. Sensitive rows are not a pre-read there:
                // the feature's "excluded from unattended contexts" claim has to
                // include the explicit "all" read, not just the hint pass.
                const unattended = !seatAllows(context.allowedTools, 'remember');
                const askedByName = !slugs.includes('all') && slugs.length > 0;
                // "all" is a bulk read the SEAT chose, not the trader. A health
                // or finance line rides it into the prompt exactly as it would
                // ride the index, so it is held out of the bulk read for every
                // seat and named back as a count. A slug asked for by name is a
                // different act: the store's own index never advertises a
                // sensitive slug, so naming one means the trader raised it.
                const held = all.filter(e => e.sensitive).length;
                const picked = askedByName
                    ? slugs.map(s => getProfileMemory(s)).filter((e): e is NonNullable<typeof e> => !!e && (!unattended || !e.sensitive))
                    : all.filter(e => !e.sensitive);
                content = picked.length === 0
                    ? 'No matching memories. The index lists what exists; "all" returns every entry.'
                    : [
                        picked.map(e => [
                            `### [${e.kind}] ${e.slug}`,
                            `_${e.description}_`,
                            `subject: ${subjectOf(e)} · tag: ${e.tag ?? 'stated'}${e.sourceSession ? ` · written in session ${e.sourceSession}` : ''}`,
                            '',
                            e.body,
                        ].join('\n')).join('\n\n'),
                        !askedByName && held > 0
                            ? `${held} sensitive entr${held === 1 ? 'y is' : 'ies are'} not included in a bulk read. Read one by slug only when the trader raises it.`
                            : '',
                    ].filter(Boolean).join('\n\n');
                break;
            }
            case 'memory_update': {
                const { flushProfileMemoryWrites } = await import('../../../learning/facts/factStore');
                const { updateProfileMemory } = await import('../../../learning/facts/writeFacts');
                const slug = asString(call.arguments.slug).trim();
                const modeRaw = asString(call.arguments.mode).trim();
                const mode = (['replace', 'append', 'patch'] as const).find(m => m === modeRaw);
                if (!slug) return rejectedResult(call, 'memory_update rejected: `slug` is required — read the row first with memory_read.');
                if (!mode) return rejectedResult(call, 'memory_update rejected: `mode` must be replace | append | patch.');
                const ifVersionRaw = call.arguments.if_version;
                if (typeof ifVersionRaw !== 'number') {
                    // Enforced rather than advised: "read before you update" is the
                    // whole contract, and a blind edit is exactly what the version
                    // gate exists to stop. memory_read returns the number.
                    return rejectedResult(call, 'memory_update rejected: `if_version` is required — call memory_read for this slug and pass the version it shows, so a concurrent edit is not overwritten blind.');
                }
                const aliasesRaw = Array.isArray(call.arguments.aliases)
                    ? call.arguments.aliases.map(a => String(a)).slice(0, 8)
                    : undefined;
                // A turn that READ a page or a forged-tool result cannot mint or
                // rewrite a profile fact from it: the text must be the trader's
                // own words, the same rule `remember` enforces. A patch that
                // only retitles or re-tags writes no fact text, so it is not
                // gated.
                if (context.untrustedSeen) {
                    const { untrustedFactIsProvable } = await import('../../../../utils/memoryWriteFilters');
                    const candidate = [
                        asString(call.arguments.description),
                        asString(call.arguments.body),
                        asString(call.arguments.new_str),
                    ].filter(s => s.length > 0).join(' ').trim();
                    if (candidate) {
                        const provable = untrustedFactIsProvable(candidate, context.lastUserMessage);
                        if (!provable.ok) return rejectedResult(call, `memory_update rejected: ${provable.reason}`);
                    }
                }
                const result = updateProfileMemory({
                    slug,
                    mode,
                    body: asString(call.arguments.body) || undefined,
                    oldStr: asString(call.arguments.old_str) || undefined,
                    newStr: typeof call.arguments.new_str === 'string' ? call.arguments.new_str : undefined,
                    title: asString(call.arguments.title) || undefined,
                    description: asString(call.arguments.description) || undefined,
                    aliases: aliasesRaw,
                    section: asString(call.arguments.section) || undefined,
                    ifVersion: ifVersionRaw,
                }, getActiveUsername());
                if (!result.ok) {
                    if (result.current) {
                        content = JSON.stringify({
                            saved: false,
                            conflict: /version conflict/.test(result.reason),
                            slug: result.current.slug,
                            if_version: result.current.version ?? 1,
                            current_description: result.current.description,
                            current_body: result.current.body,
                            note: `${result.reason}. Merge your change into this content and call memory_update again with if_version set to the number above.`,
                        });
                        break;
                    }
                    return rejectedResult(call, `memory_update rejected: ${result.reason}`);
                }
                const landedUpdate = await flushProfileMemoryWrites();
                if (!landedUpdate.ok) {
                    return rejectedResult(call, `memory_update rejected: the edit did not reach storage${landedUpdate.error ? ` (${landedUpdate.error})` : ''}. The row is unchanged on disk.`);
                }
                content = JSON.stringify({
                    saved: true, slug: result.entry.slug, mode: result.mode,
                    version: result.entry.version ?? 1,
                    ...(result.previous ? { previous_body: result.previous.body, previous_updated_at: result.previous.updatedAt } : {}),
                    note: 'Updated in place — the audit trail keeps the previous value and the version.',
                });
                break;
            }
            case 'forget': case 'memory_delete': {
                const { flushProfileMemoryWrites } = await import('../../../learning/facts/factStore');
                const { getProfileMemory } = await import('../../../learning/facts/readFacts');
                const { forgetProfileMemory } = await import('../../../learning/facts/writeFacts');
                const { explicitlyRequestedDelete } = await import('../../../../utils/memoryWriteFilters');
                const slug = asString(call.arguments.slug);
                const entry = slug ? getProfileMemory(slug, getActiveUsername()) : undefined;
                if (!entry) {
                    return rejectedResult(call, `forget rejected: no memory with slug "${slug}". Check the index for the exact slug.`);
                }
                // The model may remove its own rows freely; a trader-authored row
                // needs the trader's explicit request in THIS turn.
                const modelAuthored = entry.source === 'model' || entry.source === 'auto' || entry.author === 'model';
                if (!modelAuthored && !explicitlyRequestedDelete(context.lastUserMessage, slug, entry.description)) {
                    return rejectedResult(call, `forget rejected: the trader did not ask to delete "${slug}" in this turn. Leave it, or ask them to say which memory to forget.`);
                }
                const gone = forgetProfileMemory(slug, getActiveUsername(), 'model');
                if (!gone.gone) {
                    return rejectedResult(call, `forget rejected: "${slug}" could not be removed.`);
                }
                const landedDelete = await flushProfileMemoryWrites();
                if (!landedDelete.ok) {
                    return rejectedResult(call, `forget rejected: the deletion did not reach storage${landedDelete.error ? ` (${landedDelete.error})` : ''}. The row is still on disk.`);
                }
                // Say what actually left the store. A line that was the ONLY
                // source of another line goes with it, and a survivor that
                // absorbed other facts took those records down too — either
                // case is more than the trader named, and a receipt that said
                // only "removed: true" would under-report a delete.
                content = JSON.stringify({
                    removed: true,
                    slug,
                    ...(gone.removed.length > 1 ? { alsoRemoved: gone.removed.slice(1) } : {}),
                    ...(gone.carried.length > 0 ? { itAlsoCarried: gone.carried } : {}),
                    undoUntil: gone.undoUntil,
                    note: 'Soft-deleted — gone from every future index; restorable in Settings → Assistant memory for 30 days.',
                });
                break;
            }
            case 'memory': {
                // The BOUNDED curated files (USER.md / MEMORY.md). Atomic
                // batch, hard caps, receipt with an undo snapshot — the
                // agent curates; nothing is ever silently truncated.
                const { applyCuratedMemoryOps } = await import('../../../learning/curatedMemory/editCuratedMemory');
                const targetRaw = asString(call.arguments.target).toLowerCase();
                if (targetRaw !== 'user' && targetRaw !== 'memory') {
                    return rejectedResult(call, 'memory rejected: target must be "user" (USER.md) or "memory" (MEMORY.md).');
                }
                const rawOps = call.arguments.operations;
                if (!Array.isArray(rawOps) || rawOps.length === 0) {
                    return rejectedResult(call, 'memory rejected: operations must be a non-empty array of { action, old_text?, content? }.');
                }
                const operations: Array<{ action: 'add' | 'patch' | 'remove'; old_text?: string; content?: string }> = [];
                const badOps: Array<{ index: number; action: string }> = [];
                for (const [index, op] of rawOps.entries()) {
                    const o = (op ?? {}) as Record<string, unknown>;
                    const action = asString(o.action).toLowerCase();
                    // Do NOT coerce an unknown action to 'add': a typo like
                    // "removee" would silently append a memory entry instead
                    // of deleting one. Refuse here AND in the core gate.
                    if (action !== 'add' && action !== 'patch' && action !== 'remove') {
                        badOps.push({ index, action });
                        continue;
                    }
                    operations.push({
                        action,
                        ...(typeof o.old_text === 'string' ? { old_text: o.old_text } : {}),
                        ...(typeof o.content === 'string' ? { content: o.content } : {}),
                    });
                }
                if (badOps.length > 0) {
                    return rejectedResult(call, `memory rejected: operations[${badOps[0].index}].action "${badOps[0].action}" is not add | patch | remove.`);
                }
                // The SAME privacy gate every other memory writer passes. A
                // bounded curated file is still durable memory: secrets,
                // safeguard overrides and (unless opted in) sensitive personal
                // categories never land there just because the tool is new.
                const { filterMemoryWrite } = await import('../../../../utils/memoryWriteFilters');
                const sensitiveAllowed = getHarnessSettings().sensitiveMemoryEnabled === true;
                for (const [index, op] of operations.entries()) {
                    const verdict = filterMemoryWrite(`${op.old_text ?? ''}\n${op.content ?? ''}`);
                    if (verdict.refused) return rejectedResult(call, `memory rejected: operations[${index}].content ${verdict.refused}`);
                    if (verdict.sensitive && !sensitiveAllowed) {
                        return rejectedResult(call, `memory rejected: operations[${index}] is a sensitive-category entry (health/finances/identity) and the sensitive-memory setting is off`);
                    }
                }
                const receipt = await applyCuratedMemoryOps(targetRaw, operations);
                return { toolCallId: call.id, name: call.name, ok: receipt.ok, content: JSON.stringify(receipt) };
            }
        default:
            throw new Error(`runMemoryWriteTool: ${call.name} is not one of its tools`);
    }
    return { content, pagingTail: '' };
}
