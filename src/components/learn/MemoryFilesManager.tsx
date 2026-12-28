import React, { useCallback } from 'react';
import type { ProviderConfig } from '../../types/provider';
import { SUGGESTIONS_FILE_NAME } from '../../services/learning/notebook/notebookMap';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { FilePage } from './notebook/FilePage';
import { FolderCards } from './notebook/FolderCards';
import { FolderList } from './notebook/FolderList';
import { FolderPage } from './notebook/FolderPage';
import { MemoryBehaviorCard } from './notebook/MemoryBehaviorCard';
import { NotebookRecovery } from './notebook/NotebookRecovery';
import { SuggestionsPage } from './notebook/SuggestionsPage';
import { useNewNotebookItem } from './notebook/useNewNotebookItem';
import { useNotebookPages } from './notebook/useNotebookPages';
import { useNotebookReviewRun } from './notebook/useNotebookReviewRun';
import { useNotebookStore } from './notebook/useNotebookStore';

interface MemoryFilesManagerProps {
    /** Whose notebook this is; each profile has its own. */
    username?: string;
    isGlobalMemoryEnabled?: boolean;
    setIsGlobalMemoryEnabled?: (enabled: boolean) => void;
    /** The provider and model that keep the memory. */
    memoryConfig?: ProviderConfig | null;
}

/** Settings → Memory: the folders and Markdown files that the model can read. August keeps some of them up to date itself. */
const MemoryFilesManager: React.FC<MemoryFilesManagerProps> = ({
    username,
    isGlobalMemoryEnabled,
    setIsGlobalMemoryEnabled,
    memoryConfig,
}) => {
    const activeUser = username || 'default';
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const store = useNotebookStore(activeUser, confirm);
    const { folders, files, stats, refresh, corruptSidecars, restoreSidecar } = store;
    const pages = useNotebookPages(store, activeUser, confirm);
    const { selectedFolder, selectedFile, setSelectedFolderId } = pages;
    const { newFolder, newFile, closeBoth } = useNewNotebookItem(pages, activeUser, refresh);
    const { isReviewing, runReview } = useNotebookReviewRun(activeUser, memoryConfig, refresh);

    const suggestionsFile = files.find(f => f.name === SUGGESTIONS_FILE_NAME) ?? null;

    const openFolder = useCallback((folderId: string) => {
        setSelectedFolderId(folderId);
        closeBoth();
    }, [setSelectedFolderId, closeBoth]);

    return (
        <div className="flex flex-col h-full min-h-0 px-8 py-8 lg:px-12 lg:py-10">
            <div className="w-full max-w-4xl mx-auto flex flex-col flex-1 min-h-0">
            <div className="flex items-start justify-between gap-4 shrink-0 mb-8">
                <div>
                    <h3 className="text-3xl font-semibold text-zinc-100 tracking-tight">Memory</h3>
                    <p className="text-ui-base text-zinc-500 mt-2 leading-relaxed">
                        Notebook files the model reads. Skills, diaries, and rules live here.
                    </p>
                </div>
                <span className="shrink-0 text-ui-sm text-zinc-500 pt-2">
                    {stats.enabledCount} enabled · {stats.charCount.toLocaleString()} chars
                </span>
            </div>
            <MemoryBehaviorCard
                stats={stats}
                isGlobalMemoryEnabled={isGlobalMemoryEnabled}
                setIsGlobalMemoryEnabled={setIsGlobalMemoryEnabled}
                memoryConfig={memoryConfig}
            />
            <FolderCards folders={folders} files={files} activeUser={activeUser} refresh={refresh} onOpen={openFolder} />
            {corruptSidecars.length > 0 && <NotebookRecovery corruptSidecars={corruptSidecars} onRestore={restoreSidecar} />}

            {newFolder.isOpen && !selectedFolder && !selectedFile && (
                <div className="shrink-0 mb-4">
                    <input
                        autoFocus
                        value={newFolder.name}
                        onChange={e => newFolder.setName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') void newFolder.create(); if (e.key === 'Escape') newFolder.cancel(); }}
                        placeholder="new-folder"
                        className="w-full bg-surface-panel border border-hairline rounded-control px-4 py-3 text-ui-base text-zinc-100 outline-none focus:border-zinc-600"
                    />
                </div>
            )}

            {pages.showSuggestions ? (
                <SuggestionsPage suggestionsFile={suggestionsFile} isReviewing={isReviewing} onReview={runReview} onBack={pages.closeSuggestions} />
            ) : selectedFile ? (
                <FilePage file={selectedFile} folders={folders} pages={pages} />
            ) : selectedFolder ? (
                <FolderPage folder={selectedFolder} files={files} newFile={newFile} onOpenFile={pages.switchFile} onBack={pages.goBackToFolders} />
            ) : (
                <FolderList
                    folders={folders}
                    files={files}
                    suggestionsFile={suggestionsFile}
                    activeUser={activeUser}
                    refresh={refresh}
                    newFolder={newFolder}
                    onOpenSuggestions={pages.openSuggestions}
                    onOpenFolder={openFolder}
                />
            )}
            {ConfirmDialogComponent}
            </div>
        </div>
    );
};

export default React.memo(MemoryFilesManager);
