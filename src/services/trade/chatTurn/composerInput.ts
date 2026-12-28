/** Reads what the trader typed: the visible text, a skill opened with `/`, and references such as @#D1 or @4h. */

import { focusLineForRefs, parseComposerRefs, parseSlashSkillInvocation } from '../../../utils/composerRefs';
import { getSkill, listSkillFiles } from '../../learning/skills/skillFiles';
import { cachedSkillStatusRows, touchSkillUsage } from '../../learning/skills/skillStatus';
import type { LiveEntry } from '../chatStore';
import type { SeatTurnParams } from './seatTurn';

/** Shown for a message that is only a picture. */
export const PICTURE_ONLY_TEXT = '(chart screenshot)';

export interface ComposerInput {
    /** As shown in the chat, without the references. */
    text: string;
    /** What the model is asked. Without the name of the skill, which it gets in full. */
    question: string;
    /** The references, as one line for the model. */
    focus: string;
    skill?: { slug: string; prompt: string; viewed: SeatTurnParams['initialViewedSkills'] };
}

export const readComposerInput = (raw: string, chart: { symbol: string; interval: string }): ComposerInput => {
    const { cleaned, refs } = parseComposerRefs(raw);
    const text = cleaned.trim() || raw.trim();
    const focus = focusLineForRefs(refs);

    const statuses = cachedSkillStatusRows();
    const usable = listSkillFiles().map(({ slug }) => slug).filter(slug => statuses[slug]?.status !== 'archived');
    const slash = parseSlashSkillInvocation(cleaned, usable);
    const skill = slash ? getSkill(slash.slug) : null;
    if (!slash || !skill) return { text, question: text, focus };

    const { slug, name, version, body } = skill;
    void touchSkillUsage(slug).catch(() => { /* Only a count. */ });
    return {
        text,
        question: slash.rest || `Apply /${slug} to ${chart.symbol} ${chart.interval}.`,
        focus,
        skill: {
            slug,
            prompt: `[INVOKED PLAYBOOK — /${slug} (${name}, v${version}) — loaded deterministically by slash trigger]\n${body}`,
            viewed: [{ slug, body, version }],
        },
    };
};

/** An earlier message that is asked again. Its references and skill are no longer known. */
export const readEarlierMessage = ({ text }: LiveEntry): ComposerInput => {
    const words = text === PICTURE_ONLY_TEXT ? '' : text.trim();
    return { text: words, question: words, focus: '' };
};
