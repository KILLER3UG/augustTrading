/** Checks and cleaning for the body of a skill that a model writes. Nothing here reads or saves anything. */

import { missingSkillSections } from '../../../utils/skillFrontmatter';

/** A name in backticks soon after a word such as "call" or "use". */
const TOOL_MENTION = /\b(?:call|use|using|run|via|tool|invoke|load|open with)\b[^`\n]{0,32}`([a-z][a-z0-9_]{2,})`/gi;

/** The tools that a text tells the reader to use, but that do not exist. Nobody could follow such a step. */
export const findUnknownToolReferences = (text: string, knownTools: ReadonlySet<string>): string[] => {
    const names = [...(text || '').matchAll(TOOL_MENTION)].map(match => match[1]);
    return [...new Set(names)].filter(name => !knownTools.has(name));
};

/** The headings that a model's skill must have. The text after the words is free, as in `## Steps for a retest`. */
const REQUIRED_SECTIONS = [
    { label: 'When to Use', heading: /^#{1,6}[ \t]*when[ \t]+to[ \t]+use\b/im },
    { label: 'Procedure', heading: /^#{1,6}[ \t]*(?:procedure|steps)\b/im },
    { label: 'Pitfalls', heading: /^#{1,6}[ \t]*pitfalls\b/im },
    { label: 'Verification', heading: /^#{1,6}[ \t]*verification\b/im },
];

export const missingPlaybookSections = (body: string): string[] =>
    REQUIRED_SECTIONS.filter(s => !s.heading.test(body || '')).map(s => s.label);

/** Above this, a skill counts as long. It only changes the words of a refusal. */
export const SKILL_PRUNE_MAX_CHARS = 2800;
/** A skill that would become shorter than this is left alone. */
const SKILL_PRUNE_MIN_CHARS = 1600;

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*#{1,6}\s/;
/** A line that names a tool or a command. It is part of how the skill is checked, so it stays even when it is repeated. */
const TOOL_CHECK = /(`[a-z][a-z0-9_]{2,}`|\b(?:npm\s+run|node\s+--check|git\s+(?:status|diff)|check:[a-z-]+|--testid|curl\b|GET\s+\/|POST\s+\/|assert\s*\(|--verify|--confirm))/i;

interface SkillPruneResult {
    ok: boolean;
    /** The shorter body, or the same one when it was refused. */
    prunedBody: string;
    undoSnapshot: { priorBody: string };
    /** How many lines were removed. */
    removed: number;
    reason?: string;
}

/** The lines without repeated bullets and without more than one empty line in a row. */
const withoutRepeats = (lines: string[]): string[] => {
    const seen = new Set<string>();
    return lines.filter((line, i) => {
        if (!line.trim()) return i === 0 || !!lines[i - 1].trim();
        if (!BULLET.test(line) || TOOL_CHECK.test(line)) return true;
        const key = line.trim().replace(/\s+/g, ' ').toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

/** Removes repeated bullets and empty lines. When a check fails, it changes nothing. */
export const pruneVerifiedSkill = (body: string, opts: { maxChars?: number; minChars?: number } = {}): SkillPruneResult => {
    const original = String(body ?? '');
    const { maxChars = SKILL_PRUNE_MAX_CHARS, minChars = SKILL_PRUNE_MIN_CHARS } = opts;
    const undoSnapshot = { priorBody: original };
    const refuse = (reason: string): SkillPruneResult => ({ ok: false, prunedBody: original, undoSnapshot, removed: 0, reason });

    const lines = original.split('\n');
    const kept = withoutRepeats(lines);
    const prunedBody = kept.join('\n');
    const removed = lines.length - kept.length;
    if (removed === 0) {
        return refuse(original.length > maxChars
            ? `No duplicate bullets or repeated blank lines to remove in this ${original.length}-char playbook.`
            : 'No duplicate bullets or repeated blank lines — nothing safe to remove.');
    }
    if (prunedBody.length < minChars) return refuse(`Pruned body would be ${prunedBody.length} chars, below the ${minChars}-char floor.`);
    if (missingPlaybookSections(prunedBody).length > 0 || missingSkillSections(prunedBody).length > 0) {
        return refuse('Pruning would drop a required ## section.');
    }
    if (lines.some(line => HEADING.test(line) && !kept.includes(line))) return refuse('Pruning would alter a required heading verbatim.');
    return { ok: true, prunedBody, undoSnapshot, removed };
};
