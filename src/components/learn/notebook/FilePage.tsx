import React from 'react';
import type { MemoryFile, MemoryFolder } from '../../../types';
import { toneClass, TONE } from '../../../utils/runStatus';
import { ChevronLeftIcon } from '../../shared/Icons';
import MarkdownContent from '../../shared/MarkdownContent';
import { ToggleSwitch } from '../../shared/ToggleSwitch';
import type { NotebookPages } from './useNotebookPages';

interface FilePageProps {
    file: MemoryFile;
    folders: MemoryFolder[];
    pages: NotebookPages;
}

/** One file, as formatted text or in the editor. */
export const FilePage: React.FC<FilePageProps> = ({ file, folders, pages }) => {
    const { draft, editDraft, isDirty, isPreview, togglePreview, save, toggleEnabled, deleteFile, goBackToList } = pages;
    return (
        <div className="flex-1 min-h-0 flex flex-col">
            <button
                onClick={() => { void goBackToList(); }}
                aria-label="Back to the folder"
                className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-6 self-start"
            >
                <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Notebook
            </button>
            <div className="flex items-start justify-between gap-3 mb-2">
                <h4 className="text-ui-xl font-semibold text-zinc-100 tracking-tight font-figure">
                    {file.name}
                </h4>
                <div className="flex items-center gap-2 shrink-0">
                    <ToggleSwitch
                        checked={file.enabled}
                        onChange={() => { void toggleEnabled(file); }}
                        label="Toggle file injection"
                    />
                    <button
                        onClick={togglePreview}
                        className="px-3 py-1.5 rounded-control text-ui-dense text-zinc-400 hover:text-zinc-100 hover:bg-surface-panel transition-colors"
                    >
                        {isPreview ? 'Write' : 'Preview'}
                    </button>
                    <button
                        onClick={() => { void save(); }}
                        disabled={!isDirty}
                        className="px-3 py-1.5 rounded-control text-ui-dense bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed text-zinc-100 transition-colors"
                    >
                        Save
                    </button>
                    <button
                        onClick={() => { void deleteFile(file); }}
                        className={`px-3 py-1.5 rounded-control text-ui-dense bg-zinc-800 hover:bg-zinc-700 font-medium ${toneClass('negative', 'softText')} ${TONE.negative.hoverSoftText} transition-colors`}
                    >
                        Delete
                    </button>
                </div>
            </div>
            <div className="flex items-center justify-between gap-3 mb-8 flex-wrap">
                <p className="text-ui-base text-zinc-500">
                    {folders.find(f => f.id === file.folderId)?.name ?? file.folderId}
                    {file.autoManaged ? ' · auto-maintained' : ''}
                    {' · '}{draft.length.toLocaleString()} chars
                </p>
            </div>
            <div className="flex-1 min-h-[320px] rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
                {isPreview ? (
                    <div className="flex-1 overflow-y-auto custom-scrollbar px-8 py-8 lg:px-10 lg:py-10">
                        <MarkdownContent content={draft || '(empty file)'} className="text-ui-lede leading-8" />
                    </div>
                ) : (
                    <textarea
                        value={draft}
                        onChange={e => editDraft(e.target.value)}
                        spellCheck={false}
                        className="flex-1 w-full resize-none bg-transparent px-8 py-8 lg:px-10 lg:py-10 text-ui-lede leading-8 text-zinc-200 font-figure focus:outline-none custom-scrollbar"
                        placeholder="# Write what the model should know…"
                        aria-label={`Edit ${file.name}`}
                    />
                )}
            </div>
        </div>
    );
};
