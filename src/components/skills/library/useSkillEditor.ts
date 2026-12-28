import { useState } from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import { composeSkillMarkdown, parseSkillMarkdown, type ParsedSkillMarkdown } from '../../../services/learning/skills/skillMarkdown';
import { writeSkillFile } from '../../../services/learning/skills/writeSkill';
import { SKILL_BODY_SECTIONS, skillFormatIssues } from '../../../utils/skillFrontmatter';
import { errorText, type LibraryNote } from './libraryText';

export interface SkillDraft {
    /** Missing for a new skill. */
    slug?: string;
    name: string;
    description: string;
    body: string;
    /** The version the draft started from. Saving fails when the stored skill is newer. */
    version?: string;
}

export interface SkillEditorState {
    draft: SkillDraft | null;
    setDraft: (draft: SkillDraft) => void;
    /** The stored skill when it is newer than the draft. Saving waits until the trader has looked at it. */
    conflict: (ParsedSkillMarkdown & { version: string }) | null;
    /** Shows how the text will look instead of the text itself. */
    preview: boolean;
    setPreview: (preview: boolean) => void;
    startNew: () => void;
    startEdit: (skill: SkillFile) => void;
    close: () => void;
    /** Keeps the draft and lets it replace the newer stored version. */
    adoptCurrentVersion: () => void;
    save: () => Promise<void>;
}

/** The draft of a skill, new or existing, and saving it. */
export const useSkillEditor = (setNote: (note: LibraryNote) => void, onSaved: (slug: string) => void): SkillEditorState => {
    const [draft, setDraft] = useState<SkillDraft | null>(null);
    const [conflict, setConflict] = useState<SkillEditorState['conflict']>(null);
    const [preview, setPreview] = useState(false);

    const save = async (): Promise<void> => {
        if (!draft || conflict) return;
        // Only new skills must have the headings. Models may write skills without them.
        if (!draft.slug) {
            const issues = skillFormatIssues(
                composeSkillMarkdown(draft.name, draft.description, draft.body),
            );
            if (!draft.name.trim()) issues.unshift({ kind: 'name', what: 'no title' });
            if (issues.length > 0) {
                setNote({
                    kind: 'error',
                    text: `This skill does not follow the format yet: ${issues.map(i => i.what).join('; ')}. `
                        + 'The four headings are already in the body — fill under them, or save a draft and let the format model reshape it.',
                });
                return;
            }
        }
        try {
            const result = await writeSkillFile({
                slug: draft.slug,
                name: draft.name,
                description: draft.description,
                body: draft.body,
                ifVersion: draft.version,
            });
            if (!result.ok) {
                setNote({ kind: 'error', text: result.message });
                if (result.current) {
                    setConflict({
                        ...(parseSkillMarkdown(result.current.content) ?? { body: '' }),
                        version: result.current.version,
                    });
                }
                return;
            }
            onSaved(result.slug);
            setDraft(null);
            setConflict(null);
            setNote({ kind: 'ok', text: result.created ? 'Skill created.' : 'Skill saved.' });
        } catch (err) {
            setNote({ kind: 'error', text: `Could not save the skill: ${errorText(err)}. Your draft is still here.` });
        }
    };

    return {
        draft,
        setDraft,
        conflict,
        preview,
        setPreview,
        startNew: () => {
            // The four headings are already there, because a new skill must have them.
            setDraft({ name: '', description: '', body: SKILL_BODY_SECTIONS.map(s => `## ${s}`).join('\n\n') });
            setConflict(null);
            setPreview(false);
        },
        startEdit: skill => {
            setDraft({ slug: skill.slug, name: skill.name, description: skill.description, body: skill.body, version: skill.version });
            setPreview(false);
        },
        close: () => { setDraft(null); setConflict(null); },
        adoptCurrentVersion: () => {
            if (!conflict) return;
            setDraft(d => d ? { ...d, version: conflict.version } : d);
            setConflict(null);
            setNote({ kind: 'ok', text: 'Current version adopted. Your draft is unchanged; save when ready.' });
        },
        save,
    };
};
