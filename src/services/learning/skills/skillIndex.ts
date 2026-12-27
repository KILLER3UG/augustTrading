/** The list of skills, for the desk tools and for prompts. */

import { skillFormatIssues } from '../../../utils/skillFrontmatter';
import { listSkillFiles, skillPathOf } from './skillFiles';

export interface SkillIndexRow {
    slug: string;
    name: string;
    description: string;
    version: string;
    /** What is wrong with the format, or empty. The desk tools still list such a skill, or a model could not repair it. */
    formatIssues: string[];
    /** The extra files, as paths inside the skill. Merging a skill deletes them, so the writer has to know about them. */
    files: string[];
}

export const skillIndexRows = (): SkillIndexRow[] => listSkillFiles().map(s => ({
    slug: s.slug,
    name: s.name,
    description: s.description,
    version: s.version,
    formatIssues: skillFormatIssues(s.file.content).map(i => i.what),
    files: s.bundled.map(f => skillPathOf(f)?.slice(s.slug.length + 1) ?? f.name),
}));

/** The skills a model may be pointed to. Use this wherever a prompt names a skill: one with a wrong format is only a note. */
export const usableSkillRows = (rows: SkillIndexRow[]): SkillIndexRow[] => rows.filter(r => r.formatIssues.length === 0);

/** The list for a prompt: one line per skill that says when to use it. `skill_view` opens the rest. */
export const buildSkillsIndexForPrompt = (rows: SkillIndexRow[], max = 30, where = 'this chart'): string => {
    for (const { slug, formatIssues } of rows) {
        if (formatIssues.length > 0) {
            console.warn(`[skillIndex] "${slug}" is out of format and was NOT loaded into the prompt: ${formatIssues.join('; ')}`);
        }
    }
    const usable = usableSkillRows(rows);
    if (usable.length === 0) return '';
    return [
        `## Skills library - ${usable.length} skill${usable.length === 1 ? '' : 's'}. Each line is WHEN to use it; the body is the procedure. Open one with skill_view (pass {"skill": "<slug>"}) before acting on it, and cite the slug you used. APPLY any that match ${where}.`,
        ...usable.slice(0, max).map(r => `- ${r.slug} - ${(r.description || r.name || '(no description)').trim()}`),
        ...(usable.length > max ? [`...and ${usable.length - max} more - skill_view reads any one by slug.`] : []),
    ].join('\n');
};
