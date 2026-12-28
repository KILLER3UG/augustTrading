/**
 * What August remembers about the trader, in Settings → Memory: the facts it saved itself or was told to remember. A row
 * opens the page of that fact.
 * Trading notes are something else. They are files in the notebook, so this page only has a door to them.
 */

import React, { useEffect, useState } from 'react';
import { activeModelPair } from '../../services/infrastructure/ActiveModelConfig';
import { formatModelDisplayName } from '../../utils/providerUtils';
import DeletedMemories from './profileMemory/DeletedMemories';
import MemoryDetail from './profileMemory/MemoryDetail';
import MemoryList from './profileMemory/MemoryList';
import { useMemoryEdit } from './profileMemory/useMemoryEdit';
import { useProfileMemories } from './profileMemory/useProfileMemories';

interface ProfileMemoryCardProps {
    /** Not used: the card always shows the active model from AI setup. */
    memoryModel?: string;
    onOpenNotebook?: () => void;
    /** The page of a fact replaces the heading of the tab, so the tab must know when one is open. */
    onDetailOpenChange?: (open: boolean) => void;
}

const activeModelLabel = (): string => {
    const modelId = activeModelPair()?.split('::').slice(1).join('::');
    return modelId ? formatModelDisplayName(modelId) : 'Default from AI setup';
};

const ProfileMemoryCard: React.FC<ProfileMemoryCardProps> = ({ onOpenNotebook, onDetailOpenChange }) => {
    const memories = useProfileMemories();
    const { entries, deleted, note } = memories;
    const edit = useMemoryEdit(entries, memories.refresh);
    const [selected, setSelected] = useState<string | null>(null);
    const selectedEntry = selected ? entries.find(e => e.slug === selected) ?? null : null;

    // An effect, so that it also runs when the open fact is deleted.
    useEffect(() => {
        onDetailOpenChange?.(selectedEntry !== null);
    }, [selectedEntry, onDetailOpenChange]);

    const forget = (slug: string): Promise<void> => memories.forget(slug, () => setSelected(null));

    if (selectedEntry) {
        return (
            <div data-testid="profile-memory-card">
                <MemoryDetail
                    entry={selectedEntry}
                    edit={edit}
                    onBack={() => { setSelected(null); edit.stop(); }}
                    onDelete={() => forget(selectedEntry.slug)}
                />
            </div>
        );
    }

    return (
        <div data-testid="profile-memory-card">
            <div>
                <div className="flex items-center justify-between gap-6 rounded-control py-3 transition-colors hover:bg-white/[0.02]">
                    <div className="min-w-0">
                        <div className="text-ui-sm font-medium text-zinc-100">Export memory</div>
                        <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">
                            Download everything August remembers as a Markdown file.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() => void memories.exportAll()}
                        disabled={entries.length === 0}
                        data-testid="memory-export"
                        className="shrink-0 rounded-control bg-zinc-800 px-4 py-1 text-ui-sm font-medium text-zinc-100 transition-colors hover:bg-zinc-700 disabled:opacity-40"
                    >
                        Export
                    </button>
                </div>

                {onOpenNotebook && (
                    <div className="flex items-center justify-between gap-6 rounded-control py-3 transition-colors hover:bg-white/[0.02]">
                        <div className="min-w-0">
                            <div className="text-ui-sm font-medium text-zinc-100">Notebook files</div>
                            <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">
                                The notes August reads on every analysis.
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={onOpenNotebook}
                            data-testid="open-learn-memory"
                            className="shrink-0 rounded-control bg-zinc-800 px-3 py-1.5 text-ui-sm font-medium text-zinc-100 transition-colors hover:bg-zinc-700"
                        >
                            Open the notebook
                            <span className="ml-1 font-figure text-ui-xs text-zinc-500">Alt+5</span>
                        </button>
                    </div>
                )}

                <div className="flex items-center justify-between gap-6 rounded-control py-3 transition-colors hover:bg-white/[0.02]" data-testid="memory-active-model-row">
                    <div className="min-w-0">
                        <div className="text-ui-sm font-medium text-zinc-100">Active model</div>
                        <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">
                            Uses your active model from AI setup.
                        </p>
                    </div>
                    <span className="shrink-0 text-ui-sm text-zinc-300">{activeModelLabel()}</span>
                </div>
            </div>

            {entries.length === 0 ? (
                <p className="mt-6 rounded-control border border-dashed border-hairline px-3 py-6 text-center text-ui-dense text-zinc-600">
                    No memories yet — the assistant saves one when it learns something durable about you.
                </p>
            ) : (
                <MemoryList
                    entries={entries}
                    onOpen={entry => { setSelected(entry.slug); edit.stop(); }}
                    onEdit={entry => { setSelected(entry.slug); edit.start(entry); }}
                    onForget={forget}
                />
            )}

            {deleted.length > 0 && <DeletedMemories deleted={deleted} onRestore={memories.restore} />}

            {note && (
                <p role="status" data-testid="profile-memory-forget-note"
                    className="mt-2 rounded-control border border-hairline bg-surface-page/40 px-2.5 py-1.5 text-ui-dense leading-4 text-zinc-400">
                    {note}
                </p>
            )}
        </div>
    );
};

export default ProfileMemoryCard;
