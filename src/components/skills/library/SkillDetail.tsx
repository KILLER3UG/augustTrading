import React, { useMemo } from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import { TONE } from '../../../utils/runStatus';
import { skillFormatIssues } from '../../../utils/skillFrontmatter';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';
import { ArrowLeft, Layers, Pencil, Trash2, Wrench } from '../../shared/Icons';
import { rovingKeyDown } from '../../shared/rovingKeys';
import { buttonClass } from './libraryText';
import { SkillContents } from './SkillContents';
import type { NamedFile } from './SkillFileText';
import { SkillOverview } from './SkillOverview';
import type { SkillFormatting } from './useSkillFormatting';

export interface DetailView {
    tab: 'overview' | 'contents';
    /** The path of the open file. */
    file: string;
    /** Shows the file as it is written instead of formatted. */
    raw: boolean;
}

/** An opened skill starts with its document, because that is what matters. */
export const FIRST_VIEW: DetailView = { tab: 'contents', file: 'SKILL.md', raw: false };

interface SkillDetailProps {
    skill: SkillFile;
    view: DetailView;
    onView: (change: Partial<DetailView>) => void;
    format: SkillFormatting;
    onBack: () => void;
    onEdit: () => void;
    onDelete: () => void;
}

/** One skill: its buttons, what is wrong with its format, and the tabs Overview and Contents. */
export const SkillDetail: React.FC<SkillDetailProps> = ({ skill, view, onView, format, onBack, onEdit, onDelete }) => {
    const { available, formatting, formatWithModel } = format;
    const issues = useMemo(() => skillFormatIssues(skill.file.content), [skill]);
    const files = useMemo<NamedFile[]>(() => [
        { path: 'SKILL.md', content: skill.file.content },
        ...skill.bundled.map(f => ({ path: f.path ?? f.name, content: f.content ?? '' })),
    ], [skill]);

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={onBack}
                        aria-label="Back to skills"
                        className="inline-flex items-center gap-1.5 rounded-control px-1.5 py-1 text-ui-base text-zinc-400 transition-colors hover:text-zinc-100 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    >
                        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                        Skills
                    </button>
                    <span className="flex-1" />
                    <button
                        type="button"
                        onClick={() => void formatWithModel()}
                        disabled={!available || formatting}
                        className={`${buttonClass} disabled:opacity-40`}
                        title={available
                            ? 'Rewrite this skill into the SKILL.md format with the selected model'
                            : 'Pick a format model in the library first'}
                        data-testid="skill-format-with-model"
                    >
                        <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                        {formatting ? 'Formatting…' : 'Format'}
                    </button>
                    <button type="button" onClick={onEdit} className={buttonClass}>
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        Edit
                    </button>
                    <button
                        type="button"
                        onClick={onDelete}
                        className={`inline-flex items-center gap-1.5 rounded-control border ${TONE.negative.border} px-3 py-1.5 text-ui-dense font-medium ${TONE.negative.softText} ${TONE.negative.hoverSurface}`}
                    >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Delete
                    </button>
                </div>
                <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-300">
                        <Layers className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                        <h3 className="truncate text-ui-lg font-semibold text-zinc-100" title={humanizeSkillTitle(skill.name, skill.slug)}>{humanizeSkillTitle(skill.name, skill.slug)}</h3>
                        <p className="truncate font-mono text-ui-dense text-zinc-500">
                            rev {skill.version.slice(0, 8)} · {skill.bundled.length} support file{skill.bundled.length === 1 ? '' : 's'} · from your notebook
                            {issues.length > 0 && (
                                <span
                                    className="ml-2 inline-block rounded-control border border-zinc-400/40 bg-zinc-400/10 px-1.5 py-0.5 font-sans text-ui-2xs text-zinc-300"
                                    data-testid={`skill-format-flag-${skill.slug}`}
                                    title="This skill does not follow the SKILL.md format"
                                >
                                    format · {issues.length}
                                </span>
                            )}
                        </p>
                    </div>
                </div>
                <div className="flex gap-1" role="tablist" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })} aria-label="Skill detail">
                    {([['overview', 'Overview'], ['contents', `Contents · ${files.length}`]] as Array<[DetailView['tab'], string]>).map(([id, label]) => (
                        <button
                            key={id}
                            type="button"
                            role="tab"
                            onClick={() => onView({ tab: id })}
                            aria-selected={view.tab === id}
                            tabIndex={view.tab === id ? 0 : -1}
                            data-testid={`skill-tab-${id}`}
                            className={`rounded-control px-3 py-1.5 text-ui-dense font-medium transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${view.tab === id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-300'}`}
                        >
                            {label}
                        </button>
                    ))}
                </div>
            </div>
            {issues.length > 0 && (
                <div
                    data-testid="skill-format-issues"
                    className="flex flex-wrap items-center gap-2 rounded-control border border-zinc-400/30 bg-zinc-400/10 px-3 py-2 text-ui-dense text-zinc-300"
                >
                    <span className="min-w-0 flex-1">
                        Not in the SKILL.md format: {issues.map(i => i.what).join('; ')}.
                    </span>
                    <button
                        type="button"
                        onClick={() => void formatWithModel()}
                        disabled={!available || formatting}
                        className="rounded-control border border-zinc-400/40 px-2 py-0.5 font-medium hover:bg-zinc-400/10 disabled:opacity-40"
                    >
                        {formatting ? 'Formatting…' : 'Fix with model'}
                    </button>
                </div>
            )}
            {view.tab === 'overview' ? <SkillOverview skill={skill} /> : (
                <SkillContents
                    skill={skill}
                    files={files}
                    openPath={view.file}
                    raw={view.raw}
                    onOpenFile={file => onView({ file, raw: false })}
                    onSetRaw={raw => onView({ raw })}
                />
            )}
        </div>
    );
};
