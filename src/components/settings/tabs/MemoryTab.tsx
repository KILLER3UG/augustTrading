// TAB: Memory — the behavior switch, the notebook's folders as cards, and the
// entries index.
//
// The page follows the reference Settings → Memory shape: a "Memory behavior"
// card first (the switch that decides what the seat's memory tools may read
// and write this turn), then the notebook's folders as cards with live file
// counts and updated stamps, then the entries index grouped under
// You / Topics / Areas. The corrections log lives with the notebook it edits.
import React, { useEffect, useState } from 'react';
import ProfileMemoryCard from '../ProfileMemoryCard';
import AmendmentsInbox from '../../learn/AmendmentsInbox';
import { BrainIcon, FolderIcon, ShieldAlert } from '../../shared/Icons';
import ToggleSwitch from '../../shared/ToggleSwitch';
import { getMemoryFiles } from '../../../services/learning/notebook/notebookState';
import { subscribeMemoryFilesChanged } from '../../../services/learning/notebook/saveNotebook';
import { isTraderLearningEnabled, setTraderLearningEnabled } from '../../../services/learning/traderLearner';
import { getHarnessSettings, saveHarnessSettings } from '../../../utils/harnessSettings';
import { SettingsGroup, SettingsPageHeader } from './shared';
import { partitionMemoryFolders } from '../../../utils/uiFormatting';
import type { SettingsTabProps } from './types';

/** `SettingsTabProps`, narrowed to what this tab reads. An alias rather than an
 *  empty `interface extends` — that form is equivalent to its supertype and the
 *  lint rule flags it, and there is nothing to add here. The `onOpenLearn`
 *  binding is pre-narrowed in `SettingsMenu` so the child's callback stays
 *  typed. */
export type MemoryTabProps = SettingsTabProps;

interface FolderCard {
    id: string;
    name: string;
    count: number;
    updatedLabel: string;
}

const updatedStamp = (ms: number): string =>
    'Updated ' + new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

/** Folder cards from the live notebook store: one card per folder with the
 *  file count and the folder's latest file update. Auto-managed files (the
 *  trade diary, the harness's own folders) count too — the card is the
 *  folder's honest size, not a claim about who wrote what. */
const folderCards = (): FolderCard[] => {
    const store = getMemoryFiles();
    const cards = (store.folders || []).map((folder) => {
        const files = (store.files || []).filter(f => f.folderId === folder.id);
        let latest = 0;
        for (const f of files) { if (f.updatedAt > latest) latest = f.updatedAt; }
        return {
            id: folder.id,
            name: folder.name,
            count: files.length,
            updatedLabel: latest > 0 ? updatedStamp(latest) : 'No files yet',
        };
    });
    return cards.sort((a: FolderCard, b: FolderCard) => a.name.localeCompare(b.name));
};

/** One switch row of the behavior card: icon, title, an honest description of
 *  what the switch changes, and the control. */
const BehaviorRow: React.FC<{
    icon: React.ReactNode;
    title: string;
    description: string;
    testid: string;
    control: React.ReactNode;
}> = ({ icon, title, description, testid, control }) => (
    <div className="flex items-center justify-between gap-6 rounded-control py-3 transition-colors hover:bg-white/[0.02]" data-testid={testid}>
        <div className="flex items-center gap-3 min-w-0">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-300">{icon}</span>
            <div className="min-w-0">
                <div className="text-ui-sm font-medium text-zinc-100">{title}</div>
                <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">{description}</p>
            </div>
        </div>
        {control}
    </div>
);

const MemoryTab: React.FC<{ tab: MemoryTabProps }> = ({ tab: props }) => {
    const {
        memoryConfig,
        onOpenLearn,
        isGlobalMemoryEnabled,
        onToggleGlobalMemory,
    } = props;

    const model = memoryConfig?.selectedModel || memoryConfig?.name || undefined;
    // An entry's page IS the page — the reference drops the page title there and
    // leads with the back link, so the Memory heading belongs to the list only.
    const [detailOpen, setDetailOpen] = useState(false);
    const [showEmptyFolders, setShowEmptyFolders] = useState(false);
    const [folders, setFolders] = useState<FolderCard[]>(() => folderCards());
    // The behavior switches live HERE (the Settings page), not on the entries
    // card — one home per concern. The values read from their services on
    // mount; the entries card no longer carries them.
    const [learning, setLearning] = useState(() => isTraderLearningEnabled());
    const [sensitive, setSensitive] = useState(() => getHarnessSettings().sensitiveMemoryEnabled === true);
    const [backgroundReview, setBackgroundReview] = useState(() => getHarnessSettings().backgroundReviewEnabled !== false);
    const [memoryDream, setMemoryDream] = useState(() => getHarnessSettings().memoryDreamEnabled !== false);

    const toggleBackgroundReview = (): void => {
        const next = !backgroundReview;
        saveHarnessSettings({ backgroundReviewEnabled: next });
        setBackgroundReview(next);
    };
    const toggleMemoryDream = (): void => {
        const next = !memoryDream;
        saveHarnessSettings({ memoryDreamEnabled: next });
        setMemoryDream(next);
    };

    const toggleLearning = (): void => {
        const next = !learning;
        setTraderLearningEnabled(next);
        setLearning(next);
    };
    const toggleSensitive = (): void => {
        const next = !sensitive;
        saveHarnessSettings({ sensitiveMemoryEnabled: next });
        setSensitive(next);
    };

    useEffect(() => {
        const sync = () => setFolders(folderCards());
        sync();
        return subscribeMemoryFilesChanged(sync);
    }, []);

    const openNotebook = onOpenLearn ? () => onOpenLearn('memory') : undefined;

    return (
        <div className="animate-fade-in" data-testid="memory-tab">
            {!detailOpen && (
                <SettingsPageHeader
                    title="Memory"
                    description="View and manage the long-term memories August stores on this device."
                />
            )}

            <div className={detailOpen ? 'pt-7' : 'mt-7'}>
                {/* Memory behavior — the reference's first card: the switch that
                    decides what the seat's memory tools may read and write this
                    turn. OFF refuses everything at the executor, not just in
                    the prompt. */}
                <SettingsGroup
                    title="Memory behavior"
                    description="Controls what August may read and remember across sessions. With memory off, nothing is read from or saved to your notebook."
                >
                    <div className="py-3">
                        <BehaviorRow
                            icon={<FolderIcon className="h-4 w-4" aria-hidden="true" />}
                            title="Global memory"
                            description="When enabled, August reads and updates your preferences, habits and long-term context across chats. When off, nothing is read or saved."
                            testid="global-memory-toggle"
                            control={onToggleGlobalMemory
                                ? <ToggleSwitch checked={isGlobalMemoryEnabled !== false} onChange={onToggleGlobalMemory} label="Toggle Global Memory" />
                                : null}
                        />
                        <BehaviorRow
                            icon={<BrainIcon className="h-4 w-4" aria-hidden="true" />}
                            title="Generate memory from chats"
                            description="Allow August to save helpful long-term lessons from your chats and trading sessions."
                            testid="trader-learning-toggle"
                            control={<ToggleSwitch checked={learning} onChange={toggleLearning} label="Generate memory from chats" />}
                        />
                        <BehaviorRow
                            icon={<ShieldAlert className="h-4 w-4" aria-hidden="true" />}
                            title="Include sensitive topics in memory"
                            description="Allow facts about finances, schedule or personal context; API keys and secrets are always blocked."
                            testid="memory-sensitive-toggle"
                            control={<ToggleSwitch checked={sensitive} onChange={toggleSensitive} label="Include sensitive topics in memory" />}
                        />
                        <BehaviorRow
                            icon={<BrainIcon className="h-4 w-4" aria-hidden="true" />}
                            title="Review turns for durable lessons"
                            description="After substantive sessions, August may automatically save a dated profile note or draft skill. Every update can be undone; your trade log is never modified."
                            testid="background-review-toggle"
                            control={<ToggleSwitch checked={backgroundReview} onChange={toggleBackgroundReview} label="Review turns for durable lessons" />}
                        />
                        <BehaviorRow
                            icon={<FolderIcon className="h-4 w-4" aria-hidden="true" />}
                            title="Periodic memory consolidation"
                            description="Clean up duplicates, resolve outdated notes, and keep your memory concise after 24 hours and 5 new sessions (or when you run /dream)."
                            testid="memory-dream-toggle"
                            control={<ToggleSwitch checked={memoryDream} onChange={toggleMemoryDream} label="Periodic memory consolidation" />}
                        />
                    </div>
                </SettingsGroup>

                {/* Notebook memory — populated folders first; empty folders stay tucked behind a quiet toggle. */}
                {!detailOpen && (() => {
                    const { active: activeFolders, empty: emptyFolders } = partitionMemoryFolders(folders);
                    const renderFolder = (f: FolderCard): React.ReactNode => (
                        <div key={f.id}
                            className="flex items-center justify-between gap-4 rounded-control border border-hairline bg-surface-page/40 px-3 py-3">
                            <div className="flex items-center gap-3 min-w-0">
                                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-300">
                                    <FolderIcon className="h-4 w-4" aria-hidden="true" />
                                </span>
                                <div className="min-w-0">
                                    <div className="truncate text-ui-sm font-medium text-zinc-100">{f.name}</div>
                                    <div className="text-ui-dense text-zinc-500">
                                        {f.count} memory file{f.count === 1 ? '' : 's'} · {f.updatedLabel}
                                    </div>
                                </div>
                            </div>
                            {openNotebook && (
                                <button
                                    type="button"
                                    onClick={openNotebook}
                                    data-testid={`memory-folder-open-${f.id}`}
                                    className="shrink-0 rounded-control border border-hairline px-2.5 py-1 text-ui-xs font-medium text-zinc-300 transition-colors hover:border-line hover:text-zinc-100"
                                >
                                    Open
                                </button>
                            )}
                        </div>
                    );
                    return (
                        <div className="mt-7">
                            <SettingsGroup
                                title="Notebook memory"
                                description="Folders August reads before analyzing markets. Open one to view or edit notes."
                            >
                                <div className="py-3 space-y-3" data-testid="memory-folder-cards">
                                    {activeFolders.length === 0 ? (
                                        <p className="rounded-control border border-dashed border-hairline px-3 py-4 text-center text-ui-dense text-zinc-500">
                                            No populated folders yet — folders appear here once notes are saved.
                                        </p>
                                    ) : (
                                        <div className="grid gap-2 sm:grid-cols-2">
                                            {activeFolders.map(renderFolder)}
                                        </div>
                                    )}
                                    {emptyFolders.length > 0 && (
                                        <div>
                                            <button
                                                type="button"
                                                onClick={() => setShowEmptyFolders(v => !v)}
                                                aria-expanded={showEmptyFolders}
                                                data-testid="memory-empty-folders-toggle"
                                                className="text-ui-dense font-medium text-zinc-400 transition-colors hover:text-zinc-100"
                                            >
                                                {showEmptyFolders
                                                    ? 'Hide empty folders'
                                                    : `Show ${emptyFolders.length} empty folder${emptyFolders.length === 1 ? '' : 's'}`}
                                            </button>
                                            {showEmptyFolders && (
                                                <div className="mt-2.5 grid gap-2 sm:grid-cols-2" data-testid="memory-empty-folders-list">
                                                    {emptyFolders.map(renderFolder)}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </SettingsGroup>
                        </div>
                    );
                })()}

                <ProfileMemoryCard
                    memoryModel={model}
                    onOpenNotebook={openNotebook}
                    onDetailOpenChange={setDetailOpen}
                />

                {/* The corrections log lives with the notebook it edits (owner
                    ruling 2026-11-03: no Approvals tab). Model amendments apply
                    themselves; this keeps the before/after and the ONE Undo. */}
                <div className="mt-7">
                    <SettingsGroup
                        title="Corrections"
                        description="Recent automatic memory edits. Before and after versions are kept here so any change can be undone."
                    >
                        <div className="py-3">
                            <AmendmentsInbox />
                        </div>
                    </SettingsGroup>
                </div>
            </div>
        </div>
    );
};

export default MemoryTab;
