import React from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import { CodeIcon, Download, Eye, FileText } from '../../shared/Icons';
import { FileReading, FileSource, type NamedFile } from './SkillFileText';

interface SkillContentsProps {
    skill: SkillFile;
    /** All files of the skill, SKILL.md first. */
    files: NamedFile[];
    /** The file to show. One that is gone falls back to SKILL.md. */
    openPath: string;
    raw: boolean;
    onOpenFile: (path: string) => void;
    onSetRaw: (raw: boolean) => void;
}

const download = (file: NamedFile): void => {
    const blob = new Blob([file.content], { type: 'text/markdown' });
    const anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(blob);
    anchor.download = file.path.split('/').pop() || 'SKILL.md';
    anchor.click();
    URL.revokeObjectURL(anchor.href);
};

/** The skill's files on the left and the open one on the right, formatted or as it is written. */
export const SkillContents: React.FC<SkillContentsProps> = ({ skill, files, openPath, raw, onOpenFile, onSetRaw }) => {
    const activeFile = files.find(f => f.path === openPath) ?? files[0];
    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
            <nav aria-label="Skill files" className="flex w-full shrink-0 flex-col gap-0.5 overflow-y-auto md:w-56">
                {files.map(file => {
                    const active = activeFile.path === file.path;
                    return (
                        <button
                            key={file.path}
                            type="button"
                            onClick={() => onOpenFile(file.path)}
                            data-file-path={file.path}
                            className={`flex min-w-0 items-center gap-2 rounded-control px-2 py-1.5 text-left font-mono text-ui-dense transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'}`}
                        >
                            <FileText className="h-3 w-3 shrink-0 text-zinc-500" aria-hidden="true" />
                            <span className="truncate" title={file.path}>{file.path}</span>
                        </button>
                    );
                })}
            </nav>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-control border border-hairline bg-surface-panel">
                <div className="flex shrink-0 items-center gap-1.5 border-b border-hairline px-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-ui-dense text-zinc-500" title={activeFile.path}>/{activeFile.path}</span>
                    <button
                        type="button"
                        onClick={() => onSetRaw(false)}
                        aria-pressed={!raw}
                        aria-label="Rendered"
                        title="Rendered"
                        className={`grid h-7 w-7 place-items-center rounded-control transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${!raw ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        onClick={() => onSetRaw(true)}
                        aria-pressed={raw}
                        aria-label="Source"
                        title="Source"
                        className={`grid h-7 w-7 place-items-center rounded-control transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${raw ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        <CodeIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        onClick={() => download(activeFile)}
                        aria-label={`Download ${activeFile.path}`}
                        title="Download this file"
                        className="grid h-7 w-7 place-items-center rounded-control text-zinc-500 transition-colors hover:text-zinc-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                </div>
                <div className="min-h-0 flex-1 overflow-auto custom-scrollbar p-3" data-testid="skill-file-viewer">
                    {raw ? <FileSource content={activeFile.content} /> : <FileReading skill={skill} file={activeFile} />}
                </div>
            </div>
        </div>
    );
};
