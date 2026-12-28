/**
 * Skills that the model opened in this turn and that were cut from the chat. Their text is added again at the end, or
 * at least their names, so that the model doesn't go on without the steps it follows.
 */

import { clipNote, harnessTurn } from '../../../utils/harnessMarks';
import { estimateTokens } from '../../../utils/tokenEstimate';
import type { ChatMessage } from '../GenericProviderService';
import { textOf } from './messageTokens';
import { headOf } from './shortenedText';

/** The text of each skill opened in this turn, by name, in the order of opening. */
export type LoadedSkillBodies = ReadonlyMap<string, string>;

// Limits, because the model has already paid for this text once.
const MAX_SKILL_TOKENS = 5_000;
const MAX_TOTAL_TOKENS = 25_000;
const MAX_WINDOW_SHARE = 0.1;
/** With less room than this, naming the skill is more use than a scrap of it. */
const MIN_SKILL_TOKENS = 512;
/** Only for a first cut. The result is measured again with the real estimate. */
const CHARS_PER_TOKEN = 4;

/** Text that was shortened counts as lost. */
export const skillsLostToCompaction = (messages: readonly ChatMessage[], bodies: LoadedSkillBodies): string[] => {
    if (bodies.size === 0) return [];
    const texts = messages.map(m => textOf(m.content));
    return [...bodies].filter(([, body]) => body && !texts.some(text => text.includes(body))).map(([slug]) => slug);
};

const quoted = (slugs: readonly string[]): string => slugs.map(s => `"${s}"`).join(', ');

/** When none of them fits. */
export const skillCarryOverNotice = (slugs: readonly string[]): string =>
    harnessTurn(
        `CONTEXT COMPACTION removed the full text of skill${slugs.length === 1 ? '' : 's'} `
        + `${quoted(slugs)} that you loaded earlier in this turn. `
        + 'Re-open each with skill_view before you rely on its details — the skills index in your instructions is a trigger line, not the procedure.',
    );

const restoredSkills = (blocks: readonly string[], skipped: readonly string[]): string => {
    const intro = harnessTurn(
        'CONTEXT COMPACTION removed the full text of skills you loaded earlier in this turn. '
        + 'They are restored below, most recently loaded last. Keep applying the ones that bear on the current work; '
        + 'if one is marked truncated, call skill_view before relying on the missing part.'
        + (skipped.length > 0
            ? ` Not restored for budget: ${quoted(skipped)} — call skill_view for those before relying on them.`
            : ''),
    );
    return [intro, ...blocks].join('\n\n');
};

export interface SkillCarryOverResult {
    messages: ChatMessage[];
    /** Added again, in full or in part. */
    carried: string[];
    /** Added in part. */
    truncated: string[];
    /** Had no room. The message names them. */
    skipped: string[];
}

const blockFor = (slug: string, body: string, maxTokens: number): { block: string; isTruncated: boolean } => {
    const heading = `### skill: ${slug}`;
    const clipped = (tokens: number): string => {
        const head = headOf(body, Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN)));
        const guidance = `call skill_view {"skill":"${slug}"} if the missing part matters`;
        return `${heading}\n${head}\n${clipNote({ source: `skill ${slug}`, kept: head.length, total: body.length, guidance })}`;
    };
    const whole = `${heading}\n${body}`;
    const isLong = whole.length > maxTokens * CHARS_PER_TOKEN;
    const block = isLong ? clipped(maxTokens) : whole;
    // The heading and the note take room too.
    return estimateTokens(block) > maxTokens
        ? { block: clipped(maxTokens - 80), isTruncated: true }
        : { block, isTruncated: isLong };
};

/** `afterTokens` is what the shortened chat takes, so that it doesn't grow over its limit again. */
export const carryOverSkillBodies = (
    messages: readonly ChatMessage[],
    bodies: LoadedSkillBodies,
    { windowTokens, ceilingTokens, afterTokens }: { windowTokens: number; ceilingTokens: number; afterTokens: number },
): SkillCarryOverResult => {
    const carried: string[] = [];
    const truncated: string[] = [];
    const skipped: string[] = [];
    const lost = skillsLostToCompaction(messages, bodies);
    if (lost.length === 0) return { messages: [...messages], carried, truncated, skipped };

    const blocks: string[] = [];
    let room = Math.min(
        MAX_TOTAL_TOKENS,
        Math.floor(Math.max(0, windowTokens) * MAX_WINDOW_SHARE),
        Math.max(0, ceilingTokens - afterTokens),
    );
    for (const slug of lost) {
        const { block, isTruncated } = blockFor(slug, bodies.get(slug)!, Math.min(MAX_SKILL_TOKENS, room));
        const tokens = estimateTokens(block);
        if (room < MIN_SKILL_TOKENS || tokens > room) {
            skipped.push(slug);
            continue;
        }
        room -= tokens;
        blocks.push(block);
        carried.push(slug);
        if (isTruncated) truncated.push(slug);
    }
    const content = blocks.length > 0 ? restoredSkills(blocks, skipped) : skillCarryOverNotice(skipped);
    return { messages: [...messages, { role: 'user', content }], carried, truncated, skipped };
};
