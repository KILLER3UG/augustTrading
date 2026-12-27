/**
 * The "Dream": a regular clean-up of USER.md and MEMORY.md, so they stay short and true. It runs when it is due
 * (`dreamSchedule`) or when the trader types /dream, and it can be undone (`undoMemoryDream`).
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { setCuratedMemoryTexts } from '../curatedMemory/editCuratedMemory';
import { captureCuratedMemorySnapshot } from '../curatedMemory/promptSnapshot';
import { formatAutopsyForPrompt } from '../executionAutopsy/autopsyFindings';
import type { ExecutionAutopsyReport } from '../executionAutopsy/autopsyReport';
import { buildExecutionAutopsy } from '../executionAutopsy/buildAutopsy';
import { isRejectedFingerprint } from '../rejectedFingerprints';
import type { SkillMeta } from '../skills/skillStatus';
import { consolidateMemoryCore, type DreamCoreResult } from './consolidateMemory';
import { demoteLosingSkills, type DreamDemotedSkill } from './demoteLosingSkills';
import { dreamEligibility, readDreamState, saveDreamState, type DreamEligibility } from './dreamSchedule';
import { gatherExperience, type DreamExperience } from './gatherExperience';
import { appendMemoryHistory, formatDreamHistorySection, MEMORY_HISTORY_FILE_NAME } from './memoryHistory';
import { buildDreamUndoPayload, setLastDreamUndo } from './undoMemoryDream';

export interface DreamRunResult {
    ran: boolean;
    manual: boolean;
    eligibility?: DreamEligibility;
    core?: DreamCoreResult;
    beforeSnapshot?: { userMd: string; memoryMd: string };
    undoSnapshot?: { userMd: string; memoryMd: string };
    demotedSkills?: DreamDemotedSkill[];
    skillMetaUndoSnapshot?: Record<string, SkillMeta>;
    error?: string;
}

export interface DreamRunOptions {
    /** The trader asked for it, so it runs even when it is not due. */
    manual?: boolean;
    username?: string;
    nowMs?: number;
    /** Replaces `gatherExperience` in tests. */
    gather?: () => DreamExperience;
}

let dreamInFlight: Promise<DreamRunResult> | null = null;

/** Runs one clean-up. A call made while one is running gets that run's result. */
export const runMemoryDream = async (options: DreamRunOptions = {}): Promise<DreamRunResult> => {
    if (dreamInFlight) return dreamInFlight;
    dreamInFlight = runOnce(options).finally(() => { dreamInFlight = null; });
    return dreamInFlight;
};

/** The report as a new memory, unless the trader rejected it before. If that cannot be checked, it is left out. */
const autopsyMemory = async (
    autopsy: ExecutionAutopsyReport | undefined,
    username: string,
): Promise<{ entry?: string; note?: string }> => {
    if (!autopsy?.sufficientSample || autopsy.findings.length === 0) return {};
    const entry = formatAutopsyForPrompt(autopsy);
    try {
        const rejected = await isRejectedFingerprint({ kind: 'memory', target: 'memory', content: entry }, username);
        return rejected
            ? { note: 'Autopsy finding withheld: previously rejected by trader (rejectedFingerprints).' }
            : { entry };
    } catch {
        return { note: 'Autopsy finding withheld: durable rejection store unreadable (fail-closed).' };
    }
};

const runOnce = async (options: DreamRunOptions): Promise<DreamRunResult> => {
    const username = options.username || getActiveUsername() || 'default';
    const nowMs = options.nowMs ?? Date.now();
    const manual = !!options.manual;
    const state = await readDreamState(username);
    const sinceMs = state.lastRunAt ? Date.parse(state.lastRunAt) || 0 : 0;
    const { newSessions, corrections, ledger, signalRows = [], paperTrades = [] } =
        await (options.gather ? options.gather() : gatherExperience(username, sinceMs));
    const eligibility = dreamEligibility(state, newSessions, nowMs);
    if (!manual && !eligibility.eligible) {
        return { ran: false, manual, eligibility, error: eligibility.reasons.join('; ') };
    }

    const { userMd, memoryMd } = await captureCuratedMemorySnapshot(username);
    const beforeSnapshot = { userMd, memoryMd };
    const autopsy = signalRows.length + paperTrades.length > 0
        ? buildExecutionAutopsy({ signals: signalRows, paperTrades })
        : undefined;
    const { entry, note } = await autopsyMemory(autopsy, username);
    const core = consolidateMemoryCore({ userMd, memoryMd, nowMs, ledger, autopsy, extraMemoryEntry: entry });
    if (note) core.notes.push(note);
    if (corrections.length > 0) core.notes.push(`Reviewed ${corrections.length} correction-cue turn(s) since the last run.`);

    const receipts = await setCuratedMemoryTexts([
        { target: 'user', text: core.userMd },
        { target: 'memory', text: core.memoryMd },
    ], username);
    const failed = receipts.find(r => !r.ok);
    if (failed) {
        return {
            ran: false,
            manual,
            eligibility,
            beforeSnapshot,
            undoSnapshot: beforeSnapshot,
            error: `consolidation pair refused (${failed.target}: ${failed.error ?? 'write failed'}) — no bytes were changed`,
        };
    }
    await saveDreamState(username, { lastRunAt: new Date(nowMs).toISOString(), sessionsAtRun: newSessions });

    // Written only now, so the history never lists a removal that was refused.
    const historySection = formatDreamHistorySection(core, nowMs);
    if (historySection) {
        const history = await appendMemoryHistory(historySection, username);
        core.notes.push(history.ok
            ? `Moved ${core.entriesRemoved.length + core.capDropped.length} removed entr(y/ies) to profile/${MEMORY_HISTORY_FILE_NAME}.`
            : `History not saved: ${history.error} — the removed lines are only in this run's undo snapshot.`);
    }

    const skills = await demoteLosingSkills(autopsy, username, nowMs);
    core.notes.push(...skills.notes);

    const result: DreamRunResult = {
        ran: true,
        manual,
        eligibility,
        core,
        beforeSnapshot,
        undoSnapshot: beforeSnapshot,
        ...(skills.demoted.length > 0 ? { demotedSkills: skills.demoted } : {}),
        ...(skills.undoSnapshot ? { skillMetaUndoSnapshot: skills.undoSnapshot } : {}),
    };
    setLastDreamUndo(username, buildDreamUndoPayload(result));
    return result;
};

/** One line for the trader about what the clean-up did. */
export const formatDreamResultSummary = (result: DreamRunResult): string => {
    if (!result.ran) {
        return result.error ? `Memory consolidation skipped (${result.error}).` : 'Memory consolidation skipped.';
    }
    const { core, demotedSkills = [] } = result;
    if (!core) return 'Memory consolidated.';
    const parts: string[] = [];
    if (core.resolvedDates.length > 0) parts.push(`${core.resolvedDates.length} date(s) resolved`);
    if (core.duplicatesRemoved > 0) parts.push(`${core.duplicatesRemoved} duplicate(s) removed`);
    if (core.entriesRemoved.length > 0) parts.push(`${core.entriesRemoved.length} contradicted entry removed`);
    if (core.capDropped.length > 0) parts.push(`${core.capDropped.length} tail entry trimmed to cap`);
    if (demotedSkills.length > 0) {
        parts.push(`${demotedSkills.length} leaky playbook(s) marked stale (${demotedSkills.map(d => d.slug).join(', ')})`);
    }
    return parts.length > 0
        ? `Memory consolidated — ${parts.join(', ')}.`
        : 'Memory consolidated — clean (no duplicates or contradictions).';
};
