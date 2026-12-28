import React, { useState } from 'react';
import { PROMPT_REGISTRY, type PromptRegistryEntry } from '../../constants/promptRegistry';
import { toneClass, TONE } from '../../utils/runStatus';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { ChevronLeftIcon, LoadingIcon, SearchIcon } from '../shared/Icons';
import PromptPage, { type PromptView } from './prompts/PromptPage';
import { GroupRow, PromptRow } from './prompts/PromptRows';
import { PROMPT_GROUPS, searchPrompts, type PromptGroup } from './prompts/promptGroups';
import { usePromptOverrides } from './prompts/usePromptOverrides';

interface PromptManagerProps {
    /** Active user — overrides are stored per-user. */
    username?: string;
}

const Loading: React.FC = () => (
    <div className="flex justify-center py-16"><LoadingIcon className="w-6 h-6 text-zinc-500" aria-hidden="true" /></div>
);

/**
 * Settings > Prompts: all prompts, where they are used, and their text. Changes are stored per profile and used from
 * the next request on. The page shows the groups, then the prompts of a group or of a search, then one prompt.
 */
const PromptManager: React.FC<PromptManagerProps> = ({ username }) => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const prompts = usePromptOverrides(username || 'default');
    const [searchQuery, setSearchQuery] = useState('');
    const [group, setGroup] = useState<PromptGroup | null>(null);
    const [selected, setSelected] = useState<PromptRegistryEntry | null>(null);
    const [view, setView] = useState<PromptView>({ isDiff: false, isPreview: false });

    const isSearching = searchQuery.trim() !== '';
    const listed = isSearching ? searchPrompts(searchQuery) : group?.entries ?? [];

    const openPrompt = (entry: PromptRegistryEntry): void => {
        setSelected(entry);
        setView(v => ({ ...v, isPreview: true }));
    };

    const openGroup = (next: PromptGroup | null): void => {
        setGroup(next);
        setSearchQuery('');
    };

    const resetAll = async (): Promise<void> => {
        const ok = await confirm({
            title: 'Reset all prompts?',
            message: `This restores all ${PROMPT_REGISTRY.length} prompts to their built-in defaults. Your edits are lost.`,
            confirmLabel: 'Reset all',
            destructive: true,
            holdToConfirm: true,
        });
        if (ok) await prompts.resetAll();
    };

    return (
        <div className="flex flex-col h-full min-h-0 px-8 pb-8 pt-8 lg:px-10">
            <div className="w-full flex flex-col flex-1 min-h-0">
                <div className="flex items-start justify-between gap-4 shrink-0 pt-7 mb-8">
                    <div>
                        <h3 className="text-ui-lg font-semibold tracking-[-0.01em] text-zinc-100">Prompts</h3>
                        <p className="text-ui-sm text-zinc-500 mt-2 leading-relaxed">
                            System instructions August uses behind the scenes.
                        </p>
                        <p className="mt-2 text-ui-dense text-zinc-400" data-testid="prompts-advanced-note">
                            Advanced — August manages prompts automatically; most traders never need to edit these.
                        </p>
                    </div>
                    {prompts.editedCount > 0 && (
                        <button
                            type="button"
                            onClick={resetAll}
                            className={` shrink-0 px-3 py-2 rounded-control border ${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative', 'text')} ${TONE.negative.hoverStrongSurface} text-ui-sm font-medium transition-colors`}
                        >
                            Reset all ({prompts.editedCount})
                        </button>
                    )}
                </div>

                <div className="relative shrink-0 mb-8">
                    <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-600" aria-hidden="true" />
                    <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search prompts…"
                        className="w-full bg-surface-panel border border-hairline rounded-control pl-10 pr-3 py-3 text-ui-base text-zinc-200 placeholder-zinc-600 outline-none focus:border-zinc-600"
                        aria-label="Search prompts"
                    />
                </div>

                {selected ? (
                    <PromptPage
                        entry={selected}
                        text={prompts.textOf(selected)}
                        isEdited={prompts.isEdited(selected)}
                        view={view}
                        onView={setView}
                        onBack={() => setSelected(null)}
                        onReset={() => prompts.reset(selected)}
                    />
                ) : isSearching || group ? (
                    <div className="flex-1 min-h-0 flex flex-col">
                        {!isSearching && (
                            <button
                                onClick={() => openGroup(null)}
                                className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-6 self-start"
                            >
                                <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Back
                            </button>
                        )}
                        {group && !isSearching && (
                            <h4 className="text-lg font-medium text-zinc-100 tracking-tight mb-8">
                                {group.label}
                            </h4>
                        )}
                        <div className="flex-1 min-h-0 rounded-bubble border border-hairline bg-surface-panel overflow-hidden">
                            {prompts.isLoading ? <Loading /> : listed.length === 0 ? (
                                <p className="text-ui-base text-zinc-500 text-center py-16">
                                    {`No prompts match "${searchQuery}".`}
                                </p>
                            ) : (
                                <div className="overflow-y-auto custom-scrollbar h-full">
                                    {listed.map(entry => (
                                        <PromptRow key={entry.id} entry={entry} isEdited={prompts.isEdited(entry)} onOpen={() => openPrompt(entry)} />
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                ) : (
                    <div className="flex-1 min-h-0 rounded-bubble border border-hairline bg-surface-panel overflow-hidden">
                        {prompts.isLoading ? <Loading /> : (
                            <div className="overflow-y-auto custom-scrollbar h-full">
                                {PROMPT_GROUPS.map(g => (
                                    <GroupRow key={g.key} group={g} editedCount={g.entries.filter(prompts.isEdited).length} onOpen={() => openGroup(g)} />
                                ))}
                            </div>
                        )}
                    </div>
                )}
                {ConfirmDialogComponent}
            </div>
        </div>
    );
};

export default React.memo(PromptManager);
