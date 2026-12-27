/** Finds the skills whose own words describe a setup. */

import { skillFormatIssues } from '../../../utils/skillFrontmatter';
import { contentWords, jaccard } from '../../../utils/textOverlap';
import { listSkillFiles, type SkillFile } from '../skills/skillFiles';
import type { MemoryRetrievalQuery } from './memoryQuery';

/** A skill scoring lower than this does not match. */
const MIN_SCORE = 0.2;

export interface SkillMatch {
    skill: SkillFile;
    /** 0 to 1. */
    score: number;
}

/** Drops "Do NOT use for X" from a description, so the words of X do not count as a match. */
const positiveDescription = (description: string): string => {
    const at = description.search(/\bdo\s+not\s+use\b/i);
    return at >= 0 ? description.slice(0, at) : description;
};

/** The description counts most, because it says when to use the skill. */
const scoreSkill = (skill: SkillFile, setup: Set<string>): number =>
    jaccard(contentWords(positiveDescription(skill.description)), setup) * 0.7
    + jaccard(contentWords(skill.body), setup) * 0.3;

/**
 * Enabled skills that match, best first. Badly formatted skills are left out, as they are in the prompt's skill list.
 * With `asOfMs`, so are skills written after that time.
 */
export const rankedMatchedSkills = (
    query?: MemoryRetrievalQuery,
    asOfMs?: number,
): SkillMatch[] => {
    if (!query) return [];
    const setup = contentWords(
        [query.coin, query.direction, query.family, query.pattern, query.regime].filter(Boolean).join(' '),
    );
    if (setup.size === 0) return [];
    return listSkillFiles()
        .filter(s => s.file.enabled && (asOfMs === undefined || s.file.createdAt <= asOfMs))
        .filter(s => skillFormatIssues(s.file.content).length === 0)
        .map(skill => ({ skill, score: scoreSkill(skill, setup) }))
        .filter(m => m.score >= MIN_SCORE)
        .sort((a, b) => b.score - a.score);
};

export const skillIndexLine = (skill: SkillFile): string =>
    `${skill.slug}: ${skill.description || skill.name}`;

/** How long ago the skill was edited, so the model can tell when it may be out of date. */
export const lastEditedNote = (skill: SkillFile): string => {
    const days = Math.floor((Date.now() - skill.file.updatedAt) / 86_400_000);
    if (days <= 0) return 'edited today';
    if (days === 1) return 'edited yesterday';
    if (days <= 30) return `edited ${days}d ago`;
    if (days <= 90) return `edited ${Math.floor(days / 7)}w ago`;
    return 'edited 3+ months ago — verify before relying on it';
};
