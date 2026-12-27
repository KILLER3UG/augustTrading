/**
 * Revises a playbook (a skill) that loses money on its graded trades. It handles one playbook per background pass.
 * What counts as losing, and when the same evidence may be used again, is decided in `skillRevisionCore`.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { skillFormatIssues } from '../../utils/skillFrontmatter';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { calibrateByDimensions, type SignalCalibrationBucket } from '../signals/signalCalibration';
import { readSignals } from '../signals/signalLedger';
import { appendAutonomyRecord } from '../trade/autonomyLedger';
import { recordCall, type BackgroundSeat } from '../trade/autonomySettings';
import { readAllCases } from './caseBook/gradedCases';
import { caseSituationKey } from './caseBook/tradeCase';
import { isMemoryWriteAllowed } from './memorySwitch';
import { getSkill, skillLibraryVersion } from './skills/skillFiles';
import { skillIndexRows, usableSkillRows } from './skills/skillIndex';
import { composeSkillMarkdown, contentVersion } from './skills/skillMarkdown';
import { writeSkillFile } from './skills/writeSkill';
import {
    markSkillRevision, parseSkillRevisionState, shouldReviseSkillBucket, skillRevisionDue, skillRevisionStateKey,
    type SkillRevisionState,
} from './skillRevisionCore';

type Skill = NonNullable<ReturnType<typeof getSkill>>;

/** A losing playbook, and the group of graded trades that shows it. */
interface LosingSkill {
    skill: Skill;
    bucket: SignalCalibrationBucket;
}

const MIN_BODY_LENGTH = 80;
const MAX_FAILED_CASES = 8;

const stripFrontmatter = (text: string): string => text.replace(/^---[\s\S]*?---\s*/, '').trim();

const bodyOf = (skill: Skill): string => stripFrontmatter(skill.file.content.trim());

const inR = (r: number | null): string => r === null ? '—' : `${r.toFixed(2)}R`;

/** The first losing playbook whose evidence has not been answered yet. Buckets come with the most trades first. */
const findLosingSkill = (username: string, state: SkillRevisionState): LosingSkill | null => {
    const usable = new Set(usableSkillRows(skillIndexRows()).map(r => r.slug));
    if (usable.size === 0) return null;
    for (const bucket of calibrateByDimensions(readSignals(username))) {
        if (!usable.has(bucket.skillSlug) || !shouldReviseSkillBucket(bucket)) continue;
        const skill = getSkill(bucket.skillSlug);
        if (skill && skillRevisionDue(state, bucket.key, contentVersion(skill.file.content), bucket.fills)) return { skill, bucket };
    }
    return null;
};

/** One line for each graded trade that failed under this playbook. */
const failedCases = async (skill: Skill, username: string): Promise<string[]> =>
    (await readAllCases(username))
        .filter(c => c.situation.playbook === skill.slug && c.worked === false && c.kind !== 'decline')
        .slice(0, MAX_FAILED_CASES)
        .map(c => `- ${new Date(c.at).toISOString().slice(0, 10)} ${c.coin} [${caseSituationKey(c)}] ${typeof c.r === 'number' ? `${c.r.toFixed(2)}R` : ''} — ${c.note}`);

const revisionPrompt = ({ skill, bucket }: LosingSkill, failed: string[]): string => [
    `This trading playbook is LOSING on the graded record: expectancy ${inR(bucket.expectancyR)} per fill over ${bucket.fills} fills (hit rate ${Math.round((bucket.hitRate ?? 0) * 100)}%). The loss, not the hit rate, is why it is being revised.`,
    failed.length > 0 ? `Graded calls under it that failed:\n${failed.join('\n')}` : 'No per-case detail is stamped for it yet.',
    ``,
    `Revise the procedure so it would have filtered these failures: add or tighten the check that was missing (a condition in ## When to use, a step, a pitfall). Keep the ## When to use / ## Steps / ## Pitfalls / ## Verification headings and what the playbook is for. Do NOT add frontmatter, status, approval, win/loss ledger or performance fields.`,
    `If the evidence does not point to a specific missing check, return exactly NO_CHANGE. Otherwise return ONLY the revised body (no frontmatter).`,
    ``,
    bodyOf(skill),
].join('\n');

/** The new body, or null when it is too short, unchanged or badly formatted. */
const readRevisedBody = (raw: string, skill: Skill): string | null => {
    const body = stripFrontmatter(raw.trim().replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim());
    if (body.length < MIN_BODY_LENGTH || body === bodyOf(skill)) return null;
    return skillFormatIssues(composeSkillMarkdown(skill.name, skill.description, body)).length === 0 ? body : null;
};

/**
 * Asks the model to revise one losing playbook and saves the answer. The save itself can still refuse it.
 * Returns a line for the activity notes, or null when there was nothing to do.
 */
export const refineOneSkill = async (
    seat: BackgroundSeat,
    username: string = getActiveUsername(),
    opts: { memoryEnabled?: boolean; now?: number } = {},
): Promise<string | null> => {
    try {
        if (!(opts.memoryEnabled ?? await isMemoryWriteAllowed(username))) return null;
        const now = opts.now ?? Date.now();
        const stateKey = skillRevisionStateKey(username);
        const state = parseSkillRevisionState(await getPreferenceObject<unknown>(stateKey).catch(() => null));
        const losing = findLosingSkill(username, state);
        if (!losing) return null;
        const { skill, bucket } = losing;
        /** Marks this evidence as answered, so the next pass doesn't ask about it again. */
        const markAnswered = async (version: string): Promise<void> => {
            try {
                await setPreferenceObject(stateKey, markSkillRevision(state, bucket.key, version, bucket.fills, now));
            } catch { /* the next pass asks again, which costs one more call */ }
        };

        const raw = await seat.complete(
            revisionPrompt(losing, await failedCases(skill, username)),
            'You revise a trading desk playbook from its graded failures, like a trader rewriting a checklist after a losing streak. No invented facts, no ledger fields.',
            { maxTokens: 1200, temperature: 0.2 },
        );
        await recordCall(username);
        const oldVersion = contentVersion(skill.file.content);
        if (/^\s*NO_CHANGE\s*$/.test(raw)) {
            await markAnswered(oldVersion);
            return `Skill "${skill.slug}" is losing, but the evidence named no missing check — left as is.`;
        }
        const body = readRevisedBody(raw, skill);
        if (!body) return null;

        const { slug, name, description } = skill;
        const saved = await writeSkillFile(
            { slug, name, description, body, ifVersion: oldVersion },
            username,
            { indexVersion: skillLibraryVersion(), opened: new Map([[slug, oldVersion]]) },
        );
        if (!saved.ok) return `Skill refinement of "${slug}" refused: ${saved.message.slice(0, 120)}`;
        await markAnswered(contentVersion(getSkill(slug)?.file.content ?? composeSkillMarkdown(name, description, body)));
        appendAutonomyRecord({
            subsystem: 'skill',
            summary: `Revised playbook "${slug}" on negative expectancy (${bucket.fills} fills, ${inR(bucket.expectancyR)} per fill).`,
            undo: { kind: 'skill-restore', slug, previous: { body: bodyOf(skill), description, name } },
        }, username);
        return `Revised playbook "${slug}" on evidence.`;
    } catch (e) {
        return `Skill refinement skipped: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160);
    }
};
