/** Marks skills as stale when trades made with them lose money on average. */

import type { ExecutionAutopsyReport } from '../executionAutopsy/autopsyReport';
import { isRejectedFingerprint } from '../rejectedFingerprints';
import type { SkillMeta, SkillStatus } from '../skills/skillStatus';
import { demoteSkillToStale } from '../skills/skillTrust';

export interface DreamDemotedSkill {
    slug: string;
    priorStatus: SkillStatus;
    sample: number;
    expectancyR: number;
}

/** How a demotion is written in the list of ideas the trader rejected. */
export const skillDemotionFingerprintParts = (slug: string): { kind: string; target: string; content: string } => {
    const clean = slug.trim().toLowerCase();
    return { kind: 'skill_demotion', target: clean, content: `demote_stale:${clean}` };
};

/**
 * Demotes every skill the report calls a leak, except where the trader undid that before. If the list of rejected
 * ideas cannot be read, the skill is left alone. `undoSnapshot` is the skills' state before the first change.
 */
export const demoteLosingSkills = async (
    autopsy: ExecutionAutopsyReport | undefined,
    username: string,
    nowMs: number,
): Promise<{ demoted: DreamDemotedSkill[]; undoSnapshot?: Record<string, SkillMeta>; notes: string[] }> => {
    const demoted: DreamDemotedSkill[] = [];
    const notes: string[] = [];
    let undoSnapshot: Record<string, SkillMeta> | undefined;
    if (!autopsy?.sufficientSample) return { demoted, notes };

    for (const { key, sample, expectancyR } of autopsy.byPlaybook.filter(b => b.flaggedLeak && b.expectancyR < 0)) {
        try {
            if (await isRejectedFingerprint(skillDemotionFingerprintParts(key), username)) {
                notes.push(`Skipped demoting playbook "${key}": previously rejected/undone by trader (rejectedFingerprints).`);
                continue;
            }
        } catch {
            notes.push(`Skipped demoting playbook "${key}": durable rejection store unreadable (fail-closed).`);
            continue;
        }
        const demotion = await demoteSkillToStale(key, {
            username,
            nowMs,
            provenance: {
                rationale: `Playbook leak (N=${sample}, expectancy ${expectancyR}R)`,
                recordedAt: new Date(nowMs).toISOString(),
            },
        });
        if (demotion.ok && demotion.changed && demotion.priorStatus) {
            undoSnapshot ??= demotion.undoSnapshot;
            demoted.push({ slug: demotion.slug, priorStatus: demotion.priorStatus, sample, expectancyR });
            notes.push(`Demoted leaky playbook "${demotion.slug}" to stale (N=${sample}, expectancy ${expectancyR}R; reversible).`);
        }
    }
    return { demoted, undoSnapshot, notes };
};
