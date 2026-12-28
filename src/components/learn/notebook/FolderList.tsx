import React from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { memoryUpdatedLabel } from '../../../services/learning/memoryTopics';
import { initMemoryFiles } from '../../../services/learning/notebook/loadNotebook';
import { moveMemoryFolder } from '../../../services/learning/notebook/notebookFiles';
import { ChevronRightIcon, FileText } from '../../shared/Icons';
import { useToastActions } from '../../shared/Toast';
import { FolderRow } from './FolderRow';
import { errorText, filesInFolder, foldersInOrder } from './notebookRows';
import type { NewItemField } from './useNewNotebookItem';

interface FolderListProps {
    folders: MemoryFolder[];
    files: MemoryFile[];
    suggestionsFile: MemoryFile | null;
    activeUser: string;
    refresh: () => void;
    newFolder: NewItemField;
    onOpenSuggestions: () => void;
    onOpenFolder: (folderId: string) => void;
}

/** The first page of the notebook: the suggestions and then every folder. */
export const FolderList: React.FC<FolderListProps> = ({ folders, files, suggestionsFile, activeUser, refresh, newFolder, onOpenSuggestions, onOpenFolder }) => {
    const toast = useToastActions();
    const sorted = foldersInOrder(folders);

    const moveFolder = async (index: number, direction: -1 | 1): Promise<void> => {
        const folder = sorted[index];
        const target = sorted[index + direction];
        if (!target) return;
        try {
            await moveMemoryFolder(folder.id, target.order, activeUser);
            await initMemoryFiles(activeUser);
            refresh();
            toast.success('Folder moved', `"${folder.name}" is now ${direction === -1 ? 'higher' : 'lower'} in the notebook.`);
        } catch (e) {
            toast.error('Could not move folder', errorText(e));
        }
    };

    return (
        <div className="flex-1 min-h-0 rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
            <div className="flex items-center justify-end px-5 py-3 border-b border-hairline shrink-0">
                <button
                    type="button"
                    onClick={newFolder.toggle}
                    className="min-h-6 text-ui-sm text-zinc-400 hover:text-zinc-100 transition-colors"
                >
                    New folder
                </button>
            </div>
            <div className="flex-1 overflow-y-auto custom-scrollbar">
                <button
                    type="button"
                    onClick={onOpenSuggestions}
                    className="w-full flex items-center gap-4 px-5 py-3 border-b border-hairline hover:bg-white/[0.04] transition-colors text-left"
                >
                    <FileText className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
                    <span className="w-[26%] min-w-0 shrink-0 truncate text-ui-base font-medium text-zinc-100" title="Suggestions">
                        Suggestions
                    </span>
                    <span
                        className="min-w-0 flex-1 truncate text-ui-dense text-zinc-500"
                        title="Memory model review — tap to open"
                    >
                        Memory model review — tap to open
                    </span>
                    <span className="w-28 shrink-0 text-right text-ui-dense text-zinc-500 tabular-nums">
                        {suggestionsFile ? memoryUpdatedLabel(suggestionsFile.updatedAt) : '—'}
                    </span>
                    <ChevronRightIcon className="w-4 h-4 text-zinc-700 shrink-0" aria-hidden="true" />
                </button>
                {folders.length === 0 ? (
                    <p className="text-ui-base text-zinc-500 text-center py-16">No folders yet.</p>
                ) : (
                    sorted.map((folder, index) => (
                        <FolderRow
                            key={folder.id}
                            folder={folder}
                            files={filesInFolder(files, folder.id)}
                            isFirst={index === 0}
                            isLast={index === sorted.length - 1}
                            onOpen={() => onOpenFolder(folder.id)}
                            onMove={direction => moveFolder(index, direction)}
                        />
                    ))
                )}
            </div>
        </div>
    );
};
