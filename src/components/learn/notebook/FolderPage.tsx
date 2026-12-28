import React from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { memoryUpdatedLabel, topicSummaryOf } from '../../../services/learning/memoryTopics';
import { ChevronLeftIcon, ChevronRightIcon, FileTextIcon } from '../../shared/Icons';
import { filesInFolder } from './notebookRows';
import type { NewItemField } from './useNewNotebookItem';

interface FolderPageProps {
    folder: MemoryFolder;
    files: MemoryFile[];
    newFile: NewItemField;
    onOpenFile: (file: MemoryFile) => Promise<void>;
    onBack: () => Promise<void>;
}

/** The files of one folder: name, first line and date. */
export const FolderPage: React.FC<FolderPageProps> = ({ folder, files, newFile, onOpenFile, onBack }) => {
    const visibleFiles = filesInFolder(files, folder.id);
    return (
        <div className="flex-1 min-h-0 flex flex-col">
            <button
                onClick={() => { void onBack(); }}
                aria-label="Back to the notebook"
                className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-6 self-start"
            >
                <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Notebook
            </button>
            <h4 className="text-ui-xl font-semibold text-zinc-100 tracking-tight font-figure mb-8">
                {folder.name}
            </h4>
            <div className="flex-1 min-h-0 rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
                <div className="flex items-center justify-end px-5 py-3 border-b border-hairline shrink-0">
                    <button
                        type="button"
                        onClick={newFile.toggle}
                        className="text-ui-sm text-zinc-400 hover:text-zinc-100 transition-colors"
                    >
                        New file
                    </button>
                </div>
                {newFile.isOpen && (
                    <div className="px-5 py-3 border-b border-hairline">
                        <input
                            autoFocus
                            value={newFile.name}
                            onChange={e => newFile.setName(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') void newFile.create(); if (e.key === 'Escape') newFile.cancel(); }}
                            placeholder="my-note.md"
                            className="w-full bg-surface-page border border-hairline rounded-control px-4 py-2 text-ui-base text-zinc-100 outline-none focus:border-zinc-600"
                        />
                    </div>
                )}
                <div className="flex-1 overflow-y-auto custom-scrollbar">
                    {visibleFiles.length === 0 ? (
                        <p className="text-ui-base text-zinc-500 text-center py-16">
                            This folder is empty. Create the first file.
                        </p>
                    ) : (
                        visibleFiles.map(file => (
                            <button
                                key={file.id}
                                type="button"
                                onClick={() => { void onOpenFile(file); }}
                                className="w-full flex items-center gap-4 px-5 py-3 border-b border-hairline last:border-b-0 hover:bg-white/[0.04] transition-colors text-left"
                            >
                                <FileTextIcon className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
                                <span className="flex w-[26%] min-w-0 shrink-0 items-center gap-2">
                                    <span className="min-w-0 truncate font-figure text-ui-base text-zinc-100" title={file.name}>
                                        {file.name}
                                    </span>
                                    {file.autoManaged && (
                                        <span className="text-ui-xs first-letter:uppercase text-zinc-600 shrink-0">auto</span>
                                    )}
                                    {!file.enabled && (
                                        <span className="text-ui-xs first-letter:uppercase text-zinc-600 shrink-0">off</span>
                                    )}
                                </span>
                                <span
                                    className="min-w-0 flex-1 truncate text-ui-dense text-zinc-500"
                                    title={file.content.trim() ? topicSummaryOf(file.content) : 'Empty file'}
                                >
                                    {file.content.trim() ? topicSummaryOf(file.content) : 'Empty file'}
                                </span>
                                <span className="w-28 shrink-0 text-right text-ui-dense text-zinc-500 tabular-nums">
                                    {memoryUpdatedLabel(file.updatedAt)}
                                </span>
                                <ChevronRightIcon className="w-4 h-4 text-zinc-700 shrink-0" aria-hidden="true" />
                            </button>
                        ))
                    )}
                </div>
            </div>
        </div>
    );
};
