import { useMemo, type FC } from 'react';
import { Pencil, Trash2 } from '../../shared/Icons';
import { memoryEntryTitle, memoryUpdatedLabel } from '../../../services/learning/memoryTopics';
import type { ProfileMemoryEntry } from '../../../services/learning/facts/fact';
import { memorySectionOf, memorySectionSlug, orderMemorySections } from '../../../services/learning/facts/factSections';
import { TONE } from '../../../utils/runStatus';

const updatedLabelOf = (entry: ProfileMemoryEntry): string => {
    const at = Date.parse(entry.updatedAt);
    return Number.isFinite(at) ? memoryUpdatedLabel(at) : 'Updated unknown';
};

const rowUpdatedIso = (entry: ProfileMemoryEntry): string => {
    const at = Date.parse(entry.updatedAt);
    return Number.isFinite(at) ? new Date(at).toISOString() : 'unknown';
};

interface MemoryListProps {
    entries: ProfileMemoryEntry[];
    onOpen: (entry: ProfileMemoryEntry) => void;
    onEdit: (entry: ProfileMemoryEntry) => void;
    onForget: (slug: string) => void;
}

/** The facts under their section. A section that the model made up gets its own heading. */
const MemoryList: FC<MemoryListProps> = ({ entries, onOpen, onEdit, onForget }) => {
    const sections = useMemo(() => {
        const bySection = new Map<string, ProfileMemoryEntry[]>();
        for (const entry of entries) {
            const label = memorySectionOf(entry);
            const list = bySection.get(label);
            if (list) list.push(entry); else bySection.set(label, [entry]);
        }
        return orderMemorySections([...bySection.keys()])
            .map(label => ({ label, id: memorySectionSlug(label), rows: bySection.get(label) ?? [] }))
            .filter(section => section.rows.length > 0);
    }, [entries]);

    return (
        <div data-testid="profile-memory-list">
            {sections.map((section, index) => (
                <section
                    key={section.id}
                    data-testid={`memory-group-${section.id}`}
                    className={`${index === 0 ? 'mt-4' : 'mt-6'} border-t border-hairline pt-4`}
                >
                    <h4 className="text-ui-sm font-medium text-zinc-200">{section.label}</h4>
                    <ul className="mt-2.5 divide-y divide-hairline">
                        {section.rows.map(e => (
                            <li key={e.slug} data-testid={`memory-entry-${e.slug}`}
                                className="group relative rounded-control transition-colors hover:bg-white/[0.03]">
                                <div className="flex items-center">
                                    <button
                                        type="button"
                                        onClick={() => onOpen(e)}
                                        className="min-w-0 flex-1 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                                        aria-label={`Open memory ${memoryEntryTitle(e)}`}
                                    >
                                        <div className="flex flex-col gap-0.5 sm:grid sm:grid-cols-[minmax(0,200px)_minmax(0,1fr)_minmax(0,300px)] sm:items-baseline sm:gap-5">
                                            <span className="truncate text-ui-sm font-medium text-zinc-100" title={e.description}>
                                                {memoryEntryTitle(e)}
                                            </span>
                                            <span className="truncate text-ui-sm text-zinc-500" title={e.description}>
                                                {e.description}
                                            </span>
                                            <span className="shrink-0 text-ui-sm text-zinc-500" title={rowUpdatedIso(e)}>
                                                {updatedLabelOf(e)}
                                            </span>
                                        </div>
                                    </button>
                                    <div className="absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-1 bg-gradient-to-l from-zinc-900 via-zinc-900/80 to-transparent pl-6 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                                        <button type="button" onClick={() => onEdit(e)}
                                            aria-label={`Edit memory ${e.slug}`} title="Edit"
                                            className="rounded-control p-1.5 text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                                            <Pencil className="h-4 w-4" aria-hidden="true" />
                                        </button>
                                        <button type="button" onClick={() => onForget(e.slug)}
                                            aria-label={`Forget memory ${e.slug}`} title="Forget"
                                            className={`rounded-control p-1.5 text-zinc-500 transition-colors hover:bg-white/[0.06] ${TONE.negative.hoverSoftText}`}>
                                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                                        </button>
                                    </div>
                                </div>
                            </li>
                        ))}
                    </ul>
                </section>
            ))}
        </div>
    );
};

export default MemoryList;
