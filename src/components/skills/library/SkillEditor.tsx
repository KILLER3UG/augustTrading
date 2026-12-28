import React from 'react';
import { DONE } from '../../../utils/runStatus';
import { missingSkillSections, SKILL_BODY_SECTIONS } from '../../../utils/skillFrontmatter';
import MarkdownContent from '../../shared/MarkdownContent';
import { SavedVersion } from './SavedVersion';
import type { SkillDraft, SkillEditorState } from './useSkillEditor';

interface SkillEditorProps {
    draft: SkillDraft;
    editor: SkillEditorState;
    onCancel: () => void;
}

/** Title, description and body of a skill. It writes only SKILL.md, not the files beside it. */
export const SkillEditor: React.FC<SkillEditorProps> = ({ draft, editor, onCancel }) => {
    const { setDraft, conflict, preview, setPreview, adoptCurrentVersion, save } = editor;
    // Only a hint: an existing skill can be saved without them.
    const missingSections = missingSkillSections(draft.body);
    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-control border border-hairline bg-surface-panel p-3">
            <div className="flex items-center justify-between gap-2">
                <h3 className="truncate font-serif text-ui-lg text-zinc-100">
                    {draft.slug ?? 'New skill'}
                </h3>
                <div className="flex shrink-0 gap-2">
                    <button type="button" onClick={onCancel} className="rounded-control border border-hairline px-2 py-1 text-ui-dense text-zinc-300 hover:bg-white/5">Cancel</button>
                    <button type="button" disabled={conflict !== null} onClick={() => void save()} className={`rounded-control border ${DONE.border} ${DONE.surface} px-2 py-1 text-ui-dense font-bold ${DONE.ink} ${DONE.hoverStrongSurface} disabled:opacity-40`}>Save</button>
                </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-2">
                <label className="text-ui-dense text-zinc-500">
                    Title
                    <input
                        value={draft.name}
                        onChange={e => setDraft({ ...draft, name: e.target.value })}
                        placeholder="Breakout retest"
                        className="mt-1 w-full rounded-control border border-hairline bg-surface-page px-2 py-1.5 text-ui-base text-zinc-100 focus:border-line focus:outline-none"
                    />
                </label>
                <label className="text-ui-dense text-zinc-500">
                    Description — what it does, then when to use it
                    <textarea
                        value={draft.description}
                        onChange={e => setDraft({ ...draft, description: e.target.value })}
                        rows={3}
                        placeholder="Use this skill whenever a 1h close clears the prior range high and the retest holds. Do NOT use for range chop."
                        className="mt-1 w-full resize-y rounded-control border border-hairline bg-surface-page px-2 py-1.5 text-ui-base text-zinc-100 focus:border-line focus:outline-none"
                    />
                </label>
                <div className="flex min-h-0 flex-1 flex-col text-ui-dense text-zinc-500">
                    <div className="flex items-center justify-between gap-2">
                        <span>SKILL.md body</span>
                        <div className="flex gap-1" role="group" aria-label="Body view">
                            <button
                                type="button"
                                aria-pressed={!preview}
                                onClick={() => setPreview(false)}
                                className={`rounded-control border px-2 py-0.5 text-ui-2xs ${preview ? 'border-hairline text-zinc-500 hover:bg-white/5' : 'border-line bg-zinc-800 text-zinc-200'}`}
                            >
                                Write
                            </button>
                            <button
                                type="button"
                                aria-pressed={preview}
                                onClick={() => setPreview(true)}
                                className={`rounded-control border px-2 py-0.5 text-ui-2xs ${preview ? 'border-line bg-zinc-800 text-zinc-200' : 'border-hairline text-zinc-500 hover:bg-white/5'}`}
                            >
                                Preview
                            </button>
                        </div>
                    </div>
                    {preview ? (
                        <div
                            data-testid="skill-body-preview"
                            className="mt-1 min-h-[24vh] flex-1 overflow-y-auto rounded-control border border-hairline bg-surface-page px-2 py-1.5"
                        >
                            <MarkdownContent content={draft.body} className="text-ui-dense text-zinc-100" />
                        </div>
                    ) : (
                        <textarea
                            value={draft.body}
                            onChange={e => setDraft({ ...draft, body: e.target.value })}
                            placeholder={'## When to use\n\n## Steps\n\n1. …\n\n## Pitfalls\n\n## Verification'}
                            className="mt-1 min-h-[24vh] flex-1 resize-y rounded-control border border-hairline bg-surface-page px-2 py-1.5 font-figure text-ui-dense text-zinc-100 focus:border-line focus:outline-none"
                        />
                    )}
                </div>
                {missingSections.length > 0 && (
                    <p className="text-ui-dense text-zinc-300/90" data-testid="skill-section-hint">
                        No {missingSections.map(s => `## ${s}`).join(', ')} heading yet — a skill reads
                        best with {SKILL_BODY_SECTIONS.map(s => `## ${s}`).join(', ')}. Saving without
                        them is fine.
                    </p>
                )}
                <p className="text-ui-dense text-zinc-600">
                    This editor writes SKILL.md. Long material lives beside it —
                    import the skill's folder to add <code>references/</code>, <code>templates/</code>,
                    <code> scripts/</code> and <code>assets/</code> files.
                </p>
                {conflict && <SavedVersion conflict={conflict} onAdopt={adoptCurrentVersion} />}
            </div>
        </div>
    );
};
