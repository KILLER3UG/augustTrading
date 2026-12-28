import React from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { memoryUpdatedLabel } from '../../../services/learning/memoryTopics';
import { moveMemoryFolder } from '../../../services/learning/notebook/notebookFiles';
import { ChevronUpIcon, FolderIcon } from '../../shared/Icons';
import { filesInFolder, foldersInOrder, latestUpdate } from './notebookRows';

interface FolderCardsProps {
    folders: MemoryFolder[];
    files: MemoryFile[];
    activeUser: string;
    refresh: () => void;
    onOpen: (folderId: string) => void;
}

/** One card per folder, with its number of files and its latest change. The order is the order in the model's prompt. */
export const FolderCards: React.FC<FolderCardsProps> = ({ folders, files, activeUser, refresh, onOpen }) => (
    <div className="shrink-0 mb-8 grid gap-2 sm:grid-cols-2" data-testid="notebook-folder-cards">
        {foldersInOrder(folders).map(folder => {
            const folderFiles = filesInFolder(files, folder.id);
            const latest = latestUpdate(folderFiles);
            return (
                <div key={folder.id} className="flex items-center justify-between gap-4 rounded-control border border-hairline bg-surface-page/40 px-3 py-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-300">
                            <FolderIcon className="h-4 w-4" aria-hidden="true" />
                        </span>
                        <div className="min-w-0">
                            <div className="truncate text-ui-sm font-medium text-zinc-100">{folder.name}</div>
                            <div className="text-ui-dense text-zinc-500">
                                {folderFiles.length} memory file{folderFiles.length === 1 ? '' : 's'} · {latest ? memoryUpdatedLabel(latest) : 'No files yet'}
                            </div>
                        </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            aria-label={`Move ${folder.name} up`}
                            title="Move up"
                            disabled={folder.order === 0}
                            onClick={() => {
                                const target = foldersInOrder(folders)
                                        .find(f => f.order === folder.order - 1);
                                if (target) void moveMemoryFolder(folder.id, target.order, activeUser).then(() => refresh());
                            }}
                            className="rounded-control p-1 text-zinc-500 transition-colors hover:text-zinc-200 disabled:opacity-30"
                        >
                            <ChevronUpIcon className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            onClick={() => onOpen(folder.id)}
                            aria-label={`Open ${folder.name}`}
                            className="shrink-0 rounded-control border border-hairline px-2.5 py-1 text-ui-xs font-medium text-zinc-300 transition-colors hover:border-line hover:text-zinc-100"
                        >
                            Open
                        </button>
                    </div>
                </div>
            );
        })}
    </div>
);
