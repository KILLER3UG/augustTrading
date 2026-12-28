import type { FC } from 'react';
import { ChevronLeftIcon, Pencil } from '../../shared/Icons';
import StatusPill from '../../ui/StatusPill';
import { memoryEntryTitle } from '../../../services/learning/memoryTopics';
import type { ProfileMemoryEntry } from '../../../services/learning/facts/fact';
import { memorySectionOf } from '../../../services/learning/facts/factSections';
import { phtDayYear } from '../../../utils/timezone';
import { toneClass, TONE } from '../../../utils/runStatus';
import type { MemoryDraft, useMemoryEdit } from './useMemoryEdit';

type MemoryEdit = ReturnType<typeof useMemoryEdit>;

const dayOf = (entry: ProfileMemoryEntry): string => {
    const at = Date.parse(entry.updatedAt);
    return Number.isFinite(at) ? phtDayYear(at) : 'Unknown';
};

const MemoryEditor: FC<{ edit: MemoryEdit; draft: MemoryDraft }> = ({ edit, draft }) => (
    <div className="space-y-2 rounded-bubble border border-hairline bg-surface-page/60 p-3" data-testid={`profile-memory-editor-${draft.slug}`}>
        <input
            value={draft.description}
            onChange={ev => edit.change({ ...draft, description: ev.target.value })}
            aria-label="Memory summary"
            placeholder="One line: what this memory says"
            className="w-full rounded-control border border-hairline bg-surface-panel px-2 py-1 text-ui-dense text-zinc-100 placeholder:text-zinc-600 focus:border-accent/40 focus:outline-none"
        />
        <textarea
            value={draft.body}
            onChange={ev => edit.change({ ...draft, body: ev.target.value })}
            aria-label="Memory details"
            rows={5}
            className="w-full resize-y rounded-control border border-hairline bg-surface-panel px-2 py-1 text-ui-dense text-zinc-100 focus:border-accent/40 focus:outline-none"
        />
        {edit.error && <p role="alert" className={`text-ui-xs leading-snug ${toneClass('negative', 'softText')}`}>{edit.error}</p>}
        <div className="flex items-center gap-1.5">
            <button type="button" onClick={edit.save} disabled={!draft.body.trim()}
                data-testid={`profile-memory-save-${draft.slug}`}
                className="rounded-control bg-zinc-100 px-2.5 py-1 text-ui-xs font-bold text-zinc-900 disabled:opacity-40">
                Save
            </button>
            <button type="button" onClick={edit.stop}
                className="rounded-control border border-hairline px-2.5 py-1 text-ui-xs font-semibold text-zinc-400 hover:text-zinc-100">
                Cancel
            </button>
        </div>
    </div>
);

interface MemoryDetailProps {
    entry: ProfileMemoryEntry;
    edit: MemoryEdit;
    onBack: () => void;
    onDelete: () => void;
}

/** The page of one fact. */
const MemoryDetail: FC<MemoryDetailProps> = ({ entry, edit, onBack, onDelete }) => {
    const provenance = [memorySectionOf(entry), entry.tag ?? 'stated'].filter(Boolean).join(' · ');
    return (
        <div data-testid="memory-detail">
            <button
                type="button"
                onClick={onBack}
                data-testid="memory-back"
                className="inline-flex items-center gap-1 text-ui-dense font-medium text-zinc-400 transition-colors hover:text-zinc-100"
            >
                <ChevronLeftIcon className="h-3.5 w-3.5" aria-hidden="true" />
                Memory
            </button>
            <div className="mt-4 flex items-start justify-between gap-4">
                <h3 className="min-w-0 text-ui-xl font-semibold leading-tight tracking-[-0.01em] text-zinc-100">
                    {memoryEntryTitle(entry)}
                </h3>
                <button
                    type="button"
                    onClick={onDelete}
                    data-testid="memory-delete"
                    className={`shrink-0 rounded-control border border-hairline px-3 py-1.5 text-ui-sm font-medium text-zinc-400 transition-colors ${TONE.negative.hoverBorder} ${TONE.negative.hoverSoftText}`}
                >
                    Delete
                </button>
            </div>
            <div className="mt-4">
                <p className="text-ui-sm text-zinc-500">Last updated</p>
                <p className="mt-2.5 text-ui-sm text-zinc-200">{dayOf(entry)}</p>
            </div>
            <div className="mt-5">
                <p className="text-ui-sm text-zinc-500">Summary</p>
                <p className="mt-2.5 text-ui-sm leading-relaxed text-zinc-200">{entry.description}</p>
            </div>
            <div className="mt-5">
                <p className="text-ui-sm text-zinc-500">Details</p>
                <p className="mt-2.5 whitespace-pre-wrap text-ui-sm leading-[1.8] text-zinc-300">{entry.body}</p>
            </div>
            <div className="mt-8 flex flex-wrap items-center gap-1.5">
                <StatusPill tone="neutral" kicker title="Where this memory belongs">{provenance}</StatusPill>
                {entry.source === 'auto' && (
                    <StatusPill tone="info" kicker title="Learned automatically from your sessions">auto</StatusPill>
                )}
                {entry.sensitive && (
                    <StatusPill tone="warn" kicker title="A sensitive-category fact — excluded from pre-reads and unattended contexts">
                        sensitive
                    </StatusPill>
                )}
                <span className="font-mono text-ui-2xs text-zinc-600" title="The memory's identity">{entry.slug}</span>
            </div>
            <div className="mt-8">
                {!edit.draft ? (
                    <button
                        type="button"
                        onClick={() => edit.start(entry)}
                        className="inline-flex items-center gap-1.5 rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-semibold text-zinc-300 transition-colors hover:border-line hover:text-zinc-100"
                    >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        Edit memory
                    </button>
                ) : (
                    <MemoryEditor edit={edit} draft={edit.draft} />
                )}
            </div>
        </div>
    );
};

export default MemoryDetail;
