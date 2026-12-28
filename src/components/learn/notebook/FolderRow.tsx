import React from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { memoryUpdatedLabel } from '../../../services/learning/memoryTopics';
import { ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, FolderIcon } from '../../shared/Icons';
import { latestUpdate } from './notebookRows';

interface FolderRowProps {
    folder: MemoryFolder;
    /** The folder's own files. */
    files: MemoryFile[];
    isFirst: boolean;
    isLast: boolean;
    onOpen: () => void;
    onMove: (direction: -1 | 1) => Promise<void>;
}

/** One folder in the list. Its arrows show when the mouse is over it. */
export const FolderRow: React.FC<FolderRowProps> = ({ folder, files, isFirst, isLast, onOpen, onMove }) => {
    const count = files.length;
    const latest = latestUpdate(files);
    return (
        <div
            className="flex w-full items-center border-b border-hairline text-left transition-colors last:border-b-0 hover:bg-white/[0.04] group/folder"
        >
            <button
                type="button"
                onClick={onOpen}
                // The space at the row's edge belongs to this button, so that the whole row can be clicked.
                className="flex min-w-0 flex-1 items-center gap-4 py-3 pl-4 pr-3 text-left"
            >
                <FolderIcon className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
                <span className="w-[26%] min-w-0 shrink-0 truncate text-ui-base font-medium text-zinc-100" title={folder.name}>
                    {folder.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-ui-dense text-zinc-500" title={`${count} ${count === 1 ? 'file' : 'files'}`}>
                    {count} {count === 1 ? 'file' : 'files'}
                </span>
                <span className="w-28 shrink-0 text-right text-ui-dense text-zinc-500 tabular-nums">
                    {latest === null ? '—' : memoryUpdatedLabel(latest)}
                </span>
            </button>
            <span className="hidden group-hover/folder:flex items-center shrink-0 pr-4">
                <button
                    type="button"
                    aria-label={`Move ${folder.name} up`}
                    title="Move up"
                    disabled={isFirst}
                    onClick={() => void onMove(-1)}
                    className="rounded-control p-1 text-zinc-500 transition-colors hover:text-zinc-200 disabled:opacity-30"
                >
                    <ChevronUpIcon className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    aria-label={`Move ${folder.name} down`}
                    title="Move down"
                    disabled={isLast}
                    onClick={() => void onMove(1)}
                    className="rounded-control p-1 text-zinc-500 transition-colors hover:text-zinc-200 disabled:opacity-30"
                >
                    <ChevronDownIcon className="h-4 w-4" aria-hidden="true" />
                </button>
            </span>
            <ChevronRightIcon className="w-4 h-4 text-zinc-600 shrink-0 group-hover/folder:hidden" aria-hidden="true" />
        </div>
    );
};
