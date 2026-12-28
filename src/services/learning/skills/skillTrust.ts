/** Moves skills between statuses by fixed rules, without a model: up on real results, down when a skill loses or is not used. */

import { getActiveUsername } from '../../../utils/activeUser';
import { computeNEffective } from '../../analysis/journalTools';
import { MIN_HOLDOUT_SAMPLE } from '../../selfMod/promptRevision/types';
import { readSignals, signalEndedAt } from '../../signals/signalLedger';
import { resolveProvenance, type ProvenanceInput } from '../rejectedFingerprints';
import type { SkillManageUndoSnapshot } from './manageSkill';
import { getSkill, isBundledName } from './skillFiles';
import { parseSkillMarkdown } from './skillMarkdown';
import { pruneVerifiedSkill } from './skillPlaybook';
import { defaultMetaFor, readSkillMeta, saveSkillMeta, type SkillMeta, type SkillMetaMap, type SkillStatus } from './skillStatus';
import { writeSkillFile } from './writeSkill';

const DAY_MS = 86_400_000;
export const CURATOR_STALE_DAYS = 14;
export const CURATOR_ARCHIVE_DAYS = 30;

const isMadeByModel = (meta: SkillMeta): boolean => meta.createdBy === 'agent' || meta.createdBy === 'review';

interface SkillStaleDemotionResult {
    ok: boolean;
    changed: boolean;
    slug: string;
    priorStatus?: SkillStatus;
    status?: SkillStatus;
    undoSnapshot?: SkillMetaMap;
    reason?: string;
}

/** Marks a skill as `stale`, because its trades lose. A pinned skill is left alone. */
export const demoteSkillToStale = async (
    slug: string, opts: { username?: string; nowMs?: number; provenance?: ProvenanceInput } = {},
): Promise<SkillStaleDemotionResult> => {
    const wanted = (slug || '').trim().toLowerCase();
    if (!wanted) return { ok: false, changed: false, slug: '', reason: 'slug is required.' };
    const skill = getSkill(wanted);
    if (!skill) return { ok: false, changed: false, slug: wanted, reason: `Skill "${wanted}" not found in library.` };
    const username = opts.username || getActiveUsername() || 'default';
    const nowMs = opts.nowMs ?? Date.now();
    const map = await readSkillMeta(username);
    const meta = map[skill.slug] ?? defaultMetaFor(isBundledName(skill.file) ? 'bundled' : 'user', nowMs);
    const priorStatus = meta.status;
    const same = { changed: false, slug: skill.slug, priorStatus, status: priorStatus, undoSnapshot: map };
    if (meta.pinned === true) return { ok: false, ...same, reason: `Skill "${skill.slug}" is pinned — protected from auto-demotion.` };
    if (priorStatus === 'stale' || priorStatus === 'archived') {
        return { ok: true, ...same, reason: `Skill "${skill.slug}" is already ${priorStatus}.` };
    }
    const provenance = resolveProvenance(opts.provenance);
    const next: SkillMeta = { ...meta, status: 'stale', updatedAt: new Date(nowMs).toISOString(), ...(provenance ? { provenance } : {}) };
    await saveSkillMeta(username, { ...map, [skill.slug]: next });
    return { ok: true, changed: true, slug: skill.slug, priorStatus, status: 'stale', undoSnapshot: map };
};

interface SkillPromotionVerdict {
    promoted: boolean;
    slug: string;
    status: SkillStatus;
    /** Settled signals, with those that ran at the same time counted for less. */
    nEffective?: number;
    required: number;
    reason: string;
    /** Only when repeated lines were removed. Its undo brings them back, and the skill stays `verified`. */
    undoSnapshot?: SkillManageUndoSnapshot;
    pruned?: boolean;
    prunedCount?: number;
    notes?: string[];
}

const settledSignalCount = (username: string): number => {
    try {
        const settled = readSignals(username).filter(r => r.resolution && r.signal.source === 'signal');
        return computeNEffective(settled.map(r => ({ emittedAt: r.signal.emittedAt, resolvedAt: signalEndedAt(r) }))).nEffective;
    } catch {
        return 0;
    }
};

/** Removes repeated lines from a skill that was just promoted. When that fails, the skill stays promoted with its old text. */
const pruneAfterPromotion = async (slug: string, map: SkillMetaMap, username: string): Promise<Partial<SkillPromotionVerdict>> => {
    const skill = getSkill(slug);
    const parsed = skill && parseSkillMarkdown(skill.file.content);
    if (!skill || !parsed) return {};
    const { ok, prunedBody, removed, reason } = pruneVerifiedSkill(parsed.body);
    if (!ok) return { notes: [`Post-verification prune skipped: ${reason}`] };
    const { name, description, version } = skill;
    const written = await writeSkillFile({ slug, name, description, body: prunedBody, ifVersion: version }, username);
    if (!written.ok) return { notes: [`Post-verification prune refused by the one pen: ${written.message} — verified bytes unchanged.`] };
    return {
        undoSnapshot: { slug, action: 'patch', created: false, priorFileContent: skill.file.content, priorMeta: map },
        pruned: true,
        prunedCount: removed,
        notes: [`Pruned ${removed} duplicate line(s) after verification (reversible).`],
    };
};

/** The only way for a model's skill to become `verified`: enough settled signals. Without `evidence` they are counted here. */
export const promoteSkillToVerified = async (
    slug: string, evidence?: { nEffective?: number }, username = getActiveUsername() || 'default', provenance?: ProvenanceInput,
): Promise<SkillPromotionVerdict> => {
    const map = await readSkillMeta(username);
    const meta = map[slug];
    const required = MIN_HOLDOUT_SAMPLE;
    if (!meta) return { promoted: false, slug, status: 'probation', required, reason: `No skill "${slug}" in the lifecycle store.` };
    if (!isMadeByModel(meta)) {
        return { promoted: false, slug, status: meta.status, required, reason: `Only agent-authored skills are promotion-gated ("${slug}" is ${meta.createdBy}).` };
    }
    const nEffective = typeof evidence?.nEffective === 'number' ? evidence.nEffective : settledSignalCount(username);
    if (nEffective < required) {
        return {
            promoted: false, slug, status: meta.status, nEffective, required,
            reason: `Refused: nEffective ${nEffective} < ${required} (O-150). The skill stays ${meta.status} until the ledger proves it.`,
        };
    }
    const why = resolveProvenance(provenance);
    const next: SkillMeta = { ...meta, status: 'verified', updatedAt: new Date().toISOString(), ...(why ? { provenance: why } : {}) };
    const promotedMap = { ...map, [slug]: next };
    await saveSkillMeta(username, promotedMap);
    return {
        promoted: true, slug, status: 'verified', nEffective, required, reason: 'Promoted on empirical holdout evidence.',
        ...await pruneAfterPromotion(slug, promotedMap, username),
    };
};

interface CuratorResult {
    transitions: Array<{ slug: string; from: SkillStatus; to: SkillStatus; daysIdle: number }>;
    /** The rows before the change, for `undoSkillMetaSnapshot`. */
    undoSnapshot: SkillMetaMap;
    /** Skills that are never moved: pinned ones, and those of the trader or of August itself. */
    protectedSlugs: string[];
}

/** An unknown date counts as today. */
const daysSince = (iso: string | undefined, nowMs: number): number => {
    const time = Date.parse(iso ?? '');
    return Number.isFinite(time) ? Math.max(0, (nowMs - time) / DAY_MS) : 0;
};

/** Marks a model's unused skills as `stale`, and later as `archived`. It never deletes one. */
export const runSkillCurator = async (
    options: { nowMs?: number; staleDays?: number; archiveDays?: number; username?: string } = {},
): Promise<CuratorResult> => {
    const { nowMs = Date.now(), staleDays = CURATOR_STALE_DAYS, archiveDays = CURATOR_ARCHIVE_DAYS } = options;
    const username = options.username || getActiveUsername() || 'default';
    const map = await readSkillMeta(username);
    const next = { ...map };
    const transitions: CuratorResult['transitions'] = [];
    const protectedSlugs: string[] = [];
    for (const [slug, meta] of Object.entries(map)) {
        if (!isMadeByModel(meta) || meta.pinned === true) {
            protectedSlugs.push(slug);
            continue;
        }
        if (meta.status === 'archived') continue;
        const idle = daysSince(meta.lastUsedAt ?? meta.updatedAt ?? meta.createdAt, nowMs);
        const status = idle >= archiveDays ? 'archived' : idle >= staleDays ? 'stale' : meta.status;
        if (status === meta.status) continue;
        transitions.push({ slug, from: meta.status, to: status, daysIdle: Math.floor(idle) });
        next[slug] = { ...meta, status, updatedAt: new Date(nowMs).toISOString() };
    }
    if (transitions.length > 0) await saveSkillMeta(username, next);
    return { transitions, undoSnapshot: map, protectedSlugs };
};
