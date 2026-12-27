import { getActiveUsername } from '../../../../utils/activeUser';
import { writeModelNote } from '../../../learning/notebook/modelNotes';
import { buildNotebookMapMarkdown } from '../../../learning/notebook/notebookMap';
import { getMemoryFiles } from '../../../learning/notebook/notebookState';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import type { DeskToolHandlers } from '../types';

/** Notebook writes and corrections, and strategy drafts. */
export const notebookTools: DeskToolHandlers = {
    async get_notebook_map() {
        return { content: buildNotebookMapMarkdown() };
    },

    async write_memory_note(call, context) {
        // A note with a true quote from the trader is saved where the model asked. A note that the model worked out
        // itself goes to reflections/ with its sample size, and never becomes a rule.
        try {
            const {
                filterMemoryWrite, observedReflection, verifyMemoryProvenance, untrustedFactIsProvable,
            } = await import('../../../../utils/memoryWriteFilters');
            const folder = asString(call.arguments.folder, 'lessons');
            const fileName = asString(call.arguments.file_name, 'note');
            const bodyText = asString(call.arguments.content);
            if (!bodyText) return rejectedResult(call, 'write_memory_note rejected: content is empty');
            const verdict = filterMemoryWrite(bodyText);
            if (verdict.refused) {
                return rejectedResult(call, `write_memory_note rejected: ${verdict.refused}`);
            }
            const quote = asString(call.arguments.quote).trim();
            let stated = false;
            if (quote) {
                const provenance = verifyMemoryProvenance(quote, context.lastUserMessage);
                if (!provenance.ok) {
                    return rejectedResult(call, `write_memory_note rejected: ${provenance.reason}`);
                }
                stated = true;
            }
            const nRaw = call.arguments.n;
            const n = typeof nRaw === 'number' && Number.isFinite(nRaw) ? Math.floor(nRaw) : 0;
            if (!stated && n < 1) {
                return rejectedResult(call, 'write_memory_note rejected: an inferred note needs `n` — the sample size it was observed over. It would be saved in reflections/ as [observed n=N], context only, never a rule.');
            }
            // After reading a web page or a made tool's result, only the trader's own words may become a rule. A
            // reflection is not a rule, so it needs no such check.
            if (stated && context.untrustedSeen) {
                const provable = untrustedFactIsProvable(bodyText, context.lastUserMessage);
                if (!provable.ok) return rejectedResult(call, `write_memory_note rejected: ${provable.reason}`);
            }
            const targetFolder = stated ? folder : 'reflections';
            const files = getMemoryFiles();
            const folderRec = files.folders.find(f => f.name === targetFolder);
            const target = folderRec
                ? files.files.find(f => f.folderId === folderRec.id
                    && f.name.replace(/\.md$/i, '') === fileName.replace(/\.md$/i, ''))
                : undefined;
            const ifVersion = typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined;
            const currentVersion = target?.updatedAt ?? 0;
            if (ifVersion !== undefined && ifVersion !== currentVersion) {
                const content = JSON.stringify({
                    saved: false,
                    conflict: true,
                    where: `${targetFolder}/${target?.name ?? `${fileName}.md`}`,
                    current_version: currentVersion,
                    current_content: target?.content ?? '',
                    note: 'Stale write — nothing was written. Merge into current_content and retry with if_version set to current_version.',
                });
                return { content };
            }
            const tag = stated ? 'stated' : 'observed';
            const provenanceLine = `<!-- august-memory author=model turn=${call.id} tag=${tag}${stated ? '' : ` n=${n}`} at=${new Date().toISOString()} -->\n`;
            const savedBody = stated ? bodyText : observedReflection(bodyText, n);
            const note = await writeModelNote(
                { decision: 'append', folder: targetFolder, fileName, content: provenanceLine + savedBody },
                getActiveUsername(),
            );
            const folderName = getMemoryFiles().folders.find(f => f.id === note.folderId)?.name ?? targetFolder;
            const content = JSON.stringify({
                saved: true,
                where: `${folderName}/${note.name}`,
                tag,
                ...(stated ? {} : { n }),
                version: note.updatedAt,
                note: stated
                    ? 'Saved as a stated note. The chat shows a chip; do not narrate this write in your reply.'
                    : `Saved as an [observed n=${n}] reflection — context only, never injected as a rule. The chat shows a chip; do not narrate this write in your reply.`,
            });
            return { content };
        } catch (err) {
            return rejectedResult(call, `write_memory_note rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },

    async amend_memory(call, context) {
        // Applied at once, without approval. The amendment log keeps the text before and after, for Undo.
        try {
            const { applyAmendmentNow } = await import('../../../learning/memoryAmendments');
            const { filterMemoryWrite, isInstructionFolder, verifyMemoryProvenance, untrustedFactIsProvable } = await import('../../../../utils/memoryWriteFilters');
            const fileName = String(call.arguments.file_name ?? '').replace(/\.md$/i, '');
            const files = getMemoryFiles();
            const target = files.files.find(f => f.name.replace(/\.md$/i, '') === fileName) ?? null;
            if (!target) return rejectedResult(call, `amend_memory rejected: no notebook file "${fileName}"`);
            const folder = files.folders.find(f => f.id === target.folderId)?.name ?? '';
            const proposed = String(call.arguments.proposed_content ?? '');
            const verdict = filterMemoryWrite(proposed);
            if (verdict.refused) return rejectedResult(call, `amend_memory rejected: ${verdict.refused}`);
            // After reading a web page or a made tool's result, only the trader's own words may change the notebook.
            if (context.untrustedSeen) {
                const provable = untrustedFactIsProvable(proposed, context.lastUserMessage);
                if (!provable.ok) return rejectedResult(call, `amend_memory rejected: ${provable.reason}`);
            }
            if (isInstructionFolder(folder)) {
                const quote = asString(call.arguments.quote).trim();
                if (!quote) return rejectedResult(call, `amend_memory rejected: a correction to ${folder}/ needs a verbatim quote of the trader’s words that states it`);
                const provenance = verifyMemoryProvenance(quote, context.lastUserMessage);
                if (!provenance.ok) return rejectedResult(call, `amend_memory rejected: ${provenance.reason}`);
            }
            const ifVersion = typeof call.arguments.if_version === 'number' ? call.arguments.if_version : undefined;
            if (ifVersion !== undefined && ifVersion !== target.updatedAt) {
                const content = JSON.stringify({
                    applied: false, conflict: true, file: target.name,
                    current_version: target.updatedAt, current_content: target.content,
                    note: 'Stale correction — nothing was written. Merge into current_content and retry with if_version set to current_version.',
                });
                return { content };
            }
            const applied = await applyAmendmentNow(
                {
                    fileId: target.id,
                    kind: call.arguments.kind === 'supersede' ? 'supersede' : 'edit',
                    proposedContent: proposed,
                    reason: String(call.arguments.reason ?? ''),
                    proposedBy: 'model:desk',
                    sourceTurnId: call.id,
                },
                id => getMemoryFiles().files.find(f => f.id === id) ?? null,
                getActiveUsername(),
            );
            if (!applied.ok || !applied.amendment) {
                return rejectedResult(call, `amend_memory rejected: ${applied.error ?? 'the correction could not be applied'}`);
            }
            const after = getMemoryFiles().files.find(f => f.id === target.id);
            const content = JSON.stringify({
                applied: true,
                id: applied.amendment.id,
                file: target.name,
                version: after?.updatedAt ?? target.updatedAt,
                note: 'Applied directly. Settings → Memory keeps the before/after and Undo. Do not narrate this write in your reply.',
            });
            return { content };
        } catch (err) {
            return rejectedResult(call, `amend_memory rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },

    async propose_strategy(call) {
        // Saved as a draft in the notebook's strategies/ folder. Nothing uses it until the trader turns it on.
        try {
            const { proposeStrategy } = await import('../../../learning/strategies/strategyNotebook');
            let conditions: unknown = call.arguments.conditions;
            if (typeof conditions === 'string') {
                try { conditions = JSON.parse(conditions); } catch { conditions = [conditions]; }
            }
            if (!Array.isArray(conditions)) conditions = conditions ? [String(conditions)] : [];
            const result = await proposeStrategy({
                name: asString(call.arguments.name),
                description: asString(call.arguments.description) || undefined,
                entry: asString(call.arguments.entry),
                invalidation: asString(call.arguments.invalidation),
                stop: asString(call.arguments.stop) || undefined,
                target: asString(call.arguments.target) || undefined,
                sizing: asString(call.arguments.sizing) || undefined,
                conditions: (conditions as string[]).map(String).filter(Boolean).slice(0, 8),
                coin: asString(call.arguments.coin) || undefined,
                direction: asString(call.arguments.direction) || undefined,
                family: asString(call.arguments.family) || undefined,
                timeframe: asString(call.arguments.timeframe) || undefined,
            });
            if (!result.ok) {
                return rejectedResult(call, `propose_strategy rejected: ${result.error}. Tell the user what a complete plan needs.`);
            }
            const content = JSON.stringify({
                proposed: true,
                strategy: result.slug,
                status: 'draft',
                note: result.created
                    ? 'Draft saved. Nothing acts on it until the human activates it.'
                    : 'Existing plan revised in place (its record was kept).',
            });
            return { content };
        } catch (err) {
            return rejectedResult(call, `propose_strategy rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },
};
