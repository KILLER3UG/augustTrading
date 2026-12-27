/**
 * Asks a model to bring one skill into the usual format, when the trader presses the button for it.
 *
 * August never does this by itself, because the text is the trader's. The answer is saved like any other edit, so it is
 * refused when the skill changed in the meantime.
 */

import type { ProviderConfig } from '../../../types/provider';
import { SKILL_BODY_SECTIONS, skillFormatIssues } from '../../../utils/skillFrontmatter';
import { sendChatRequest } from '../../providers/GenericProviderService';
import { effortForTask } from '../../providers/reasoningControls';
import { TASK_BUDGETS } from '../../providers/taskBudgets';
import { getSkill, type SkillFile } from './skillFiles';
import { parseSkillMarkdown } from './skillMarkdown';
import { writeSkillFile } from './writeSkill';

const SYSTEM_PROMPT = [
    'You format ONE skill document. You do not invent procedure and you do not summarise it:',
    'you keep every step, level, condition and caveat the author wrote, and you change only the SHAPE.',
    '',
    'The format is exactly this:',
    '',
    '---',
    'name: "<the skill\'s short display title>"',
    'description: "<what it does, then when to use it>"',
    '---',
    '',
    ...SKILL_BODY_SECTIONS.map(s => `## ${s}`),
    '',
    '...where the four headings are:',
    ...SKILL_BODY_SECTIONS.map(s => `- ## ${s}`),
    '',
    'Rules:',
    '- The frontmatter is a --- fence, then name: and description:, then ---. Nothing else in the head.',
    `- Use those four ## headings and no others at that level.`,
    "- Keep the author's own words where they are already clear; do not add steps they did not write.",
    '- Return ONLY the SKILL.md content. No commentary, no preamble, no code fence.',
].join('\n');

const userPrompt = ({ name, slug, file }: SkillFile): string => [
    `Skill: ${name}`,
    `Slug: ${slug}`,
    '',
    '--- SKILL.md (current) ---',
    file.content,
    '--- end ---',
    '',
    'Rewrite it into the format above.',
].join('\n');

/** The `SKILL.md` in an answer, without a code fence or an opening line such as "Here is the skill:". */
const extractSkillMarkdown = (raw: string): string => {
    let text = raw.trim();
    text = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text)?.[1].trim() ?? text;
    const start = text.startsWith('---') ? 0 : text.indexOf('\n---') + 1;
    return text.slice(start).trim().replace(/```$/, '').trim();
};

interface SkillRewriteResult {
    ok: boolean;
    /** For the trader. */
    message: string;
    /** What was fixed, or what is still wrong. */
    issues?: string[];
    model?: string;
}

export const rewriteSkillWithModel = async ({ slug, config, username, signal }: {
    slug: string;
    config: ProviderConfig;
    username?: string;
    signal?: AbortSignal;
}): Promise<SkillRewriteResult> => {
    const skill = getSkill(slug);
    if (!skill) return { ok: false, message: `No skill "${slug}" exists.` };
    let answer: string;
    try {
        answer = await sendChatRequest(
            config,
            [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: userPrompt(skill) }],
            { maxTokens: TASK_BUDGETS.skillFormat, temperature: 0.2, reasoningEffort: effortForTask('skillFormat'), signal },
        );
    } catch (e) {
        return { ok: false, message: `The model could not be reached: ${e instanceof Error ? e.message : String(e)}. Nothing was written.` };
    }
    if (!answer?.trim()) return { ok: false, message: 'The model returned nothing. Nothing was written.' };

    const text = extractSkillMarkdown(answer);
    const wrong = skillFormatIssues(text).map(i => i.what);
    if (wrong.length > 0) {
        return { ok: false, message: `The model's rewrite still does not follow the format: ${wrong.join('; ')}. Nothing was written.`, issues: wrong };
    }
    const parsed = parseSkillMarkdown(text);
    if (!parsed) return { ok: false, message: 'The model returned no readable SKILL.md. Nothing was written.' };
    const saved = await writeSkillFile({
        slug: skill.slug,
        name: parsed.name || skill.name,
        description: parsed.description || skill.description,
        body: parsed.body,
        ifVersion: skill.version,
    }, username);
    if (!saved.ok) return { ok: false, message: saved.message };
    const fixed = skillFormatIssues(skill.file.content).map(i => i.what);
    return {
        ok: true,
        message: `Reformatted "${skill.name}" — ${fixed.length} format issue${fixed.length === 1 ? '' : 's'} fixed.`,
        issues: fixed,
        model: config.selectedModel,
    };
};
