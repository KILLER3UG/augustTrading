/**
 * Runs the two background learning jobs, the review after a turn and the Dream, on August's real stores.
 *
 * `backgroundReview.ts` and `memoryDream/` do not import the app, so they can be tested alone. This file connects them,
 * and lets the review save only memories and skills.
 */

import { getHarnessSettings } from '../../utils/harnessSettings';
import { readSignals } from '../signals/signalLedger';
import { formatAutopsyForPrompt } from './executionAutopsy/autopsyFindings';
import type { ExecutionAutopsyReport } from './executionAutopsy/autopsyReport';
import { buildExecutionAutopsy } from './executionAutopsy/buildAutopsy';
import { getPaperAccount } from '../paper/PaperBrokerService';
import { finishedPaperTrades } from '../paper/paperReadout';
import { getActiveUsername } from '../../utils/activeUser';
import {
    BACKGROUND_REVIEW_ALLOWED_TOOLS,
    runBackgroundReview,
    type BackgroundReviewEmission,
    type BackgroundReviewReceipt,
} from './backgroundReview';
import { runMemoryDream, type DreamRunResult } from './memoryDream/runMemoryDream';

/** `skillManage` needs these to check the tools a skill names. */
const knownDeskToolNames = async (): Promise<Set<string>> => {
    try {
        const { DESK_TOOL_DEFINITIONS, CHART_ACTION_TOOL_DEFS } = await import('../analysis/DeskToolsService');
        return new Set<string>([
            ...DESK_TOOL_DEFINITIONS.map(d => d.function.name),
            ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name),
            'load_tools',
        ]);
    } catch {
        return new Set<string>();
    }
};

interface EmitResult {
    ok: boolean;
    undoSnapshot?: unknown;
    error?: string;
}

/** Must be built the same way as when an undo is recorded (`writeReceipts.ts`), or a refused idea is not recognised. */
const fingerprintArgsOf = (emission: BackgroundReviewEmission): { kind: string; target: string; content: string } => {
    return emission.tool === 'memory'
        ? {
            kind: 'memory',
            target: String((emission.args as { target?: unknown }).target ?? ''),
            content: (Array.isArray((emission.args as { operations?: unknown }).operations)
                ? ((emission.args as { operations: Array<Record<string, unknown>> }).operations)
                    .flatMap(op => [String(op?.content ?? ''), String(op?.old_text ?? '')]).join(' | ')
                : ''),
        }
        : {
            kind: 'skill_manage',
            target: String((emission.args as { slug?: unknown }).slug ?? ''),
            content: [String((emission.args as { body?: unknown }).body ?? ''), String((emission.args as { description?: unknown }).description ?? '')].join(' | '),
        };
};

/** The trader is not there to stop a private detail from being saved, so the check a chat write gets runs here too. */
const privacyRefusal = async (emission: BackgroundReviewEmission): Promise<string | null> => {
    const { filterMemoryWrite } = await import('../../utils/memoryWriteFilters');
    const rawOps = emission.tool === 'memory' ? emission.args.operations : undefined;
    const fields = emission.tool === 'memory'
        ? (Array.isArray(rawOps) ? rawOps : []).flatMap(op => {
            const row = (op ?? {}) as Record<string, unknown>;
            return [String(row.content ?? ''), String(row.old_text ?? '')];
        })
        : [String(emission.args.body ?? ''), String(emission.args.description ?? '')];
    const sensitiveAllowed = getHarnessSettings().sensitiveMemoryEnabled === true;
    for (const field of fields) {
        if (!field.trim()) continue;
        const verdict = filterMemoryWrite(field);
        if (verdict.refused) return `background write refused: ${verdict.refused}`;
        if (verdict.sensitive && !sensitiveAllowed) {
            return 'background write refused: sensitive-category text with sensitive memory off';
        }
    }
    return null;
};

const write = async (emission: BackgroundReviewEmission): Promise<EmitResult> => {
    if (emission.tool === 'memory') {
        const { applyCuratedMemoryOps } = await import('./curatedMemory/editCuratedMemory');
        const args = emission.args as { target?: unknown; operations?: unknown };
        const target = args.target === 'user' || args.target === 'memory' ? args.target : null;
        if (!target || !Array.isArray(args.operations)) {
            return { ok: false, error: 'memory emission needs { target: "user" | "memory", operations: [...] }.' };
        }
        const receipt = await applyCuratedMemoryOps(target, args.operations as Parameters<typeof applyCuratedMemoryOps>[1]);
        return { ok: receipt.ok, undoSnapshot: receipt.undoSnapshot, error: receipt.error ? receipt.message : undefined };
    }
    const { skillManage } = await import('./skills/manageSkill');
    const receipt = await skillManage(
        emission.args as unknown as Parameters<typeof skillManage>[0],
        await knownDeskToolNames(),
    );
    return { ok: receipt.ok, undoSnapshot: receipt.undoSnapshot, error: receipt.error };
};

/** Checks one suggestion of the review and saves it. */
const emit = async (emission: BackgroundReviewEmission): Promise<EmitResult> => {
    // The review checks this too. Nothing else may be written from here.
    if (!BACKGROUND_REVIEW_ALLOWED_TOOLS.has(emission.tool)) {
        return { ok: false, error: `"${emission.tool}" is not a background-review tool (memory | skill_manage only).` };
    }
    const { isRejectedFingerprint } = await import('./rejectedFingerprints');
    const fingerprintArgs = fingerprintArgsOf(emission);
    // When the list of refusals cannot be read, nothing is saved: the trader may have refused this.
    let alreadyRejected: boolean;
    try {
        alreadyRejected = await isRejectedFingerprint(fingerprintArgs);
    } catch (e) {
        console.warn('[LearningPass] durable rejection store unreadable — write withheld:',
            e instanceof Error ? e.message : String(e));
        return { ok: false, error: 'skipped: the durable rejection list could not be read; write withheld' };
    }
    if (alreadyRejected) {
        return { ok: false, error: 'skipped: this rule was previously rejected or undone by the trader (durable rejected list)' };
    }
    const refusal = await privacyRefusal(emission);
    return refusal ? { ok: false, error: refusal } : write(emission);
};

/** What the closed trades say about the trader's execution. Undefined when it is already remembered or was refused. */
const newAutopsyFindings = async (): Promise<ExecutionAutopsyReport | undefined> => {
    try {
        const username = getActiveUsername() || 'default';
        const [{ getCachedCuratedMemorySnapshot }, { getCuratedMemoryText }, { isRejectedFingerprint }] = await Promise.all([
            import('./curatedMemory/promptSnapshot'),
            import('./curatedMemory/curatedStore'),
            import('./rejectedFingerprints'),
        ]);
        const signals = readSignals(username).filter(r => r.resolution && r.resolution.status !== 'never_triggered');
        const paper = await getPaperAccount(username);
        const paperTrades = Array.isArray(paper?.closedTrades) ? finishedPaperTrades(paper) : [];
        if (signals.length + paperTrades.length === 0) return undefined;
        const report = buildExecutionAutopsy({ signals, paperTrades });
        if (!report.sufficientSample || report.findings.length === 0) return undefined;
        const candidate = formatAutopsyForPrompt(report);
        const cachedMemory = getCachedCuratedMemorySnapshot(username).memoryMd;
        const liveMemory = await getCuratedMemoryText('memory', username);
        if (!candidate || cachedMemory.includes(candidate) || liveMemory.includes(candidate)) return undefined;
        const rejected = await isRejectedFingerprint({ kind: 'memory', target: 'memory', content: candidate }, username);
        return rejected ? undefined : report;
    } catch {
        // The review can do without it. This also covers a list of refusals that cannot be read.
        return undefined;
    }
};

interface AgentLearningPassInput {
    sid: string;
    userMessage: string;
    assistantMessage: string;
    toolCallCount: number;
    /** The skills opened with `skill_view`. */
    skillsUsed: string[];
}

/** Null when the review is switched off. Do not wait for it while an answer is streaming. */
export const maybeRunAgentLearningPass = async (
    input: AgentLearningPassInput,
): Promise<BackgroundReviewReceipt | null> => {
    if (!getHarnessSettings().backgroundReviewEnabled) return null;
    return runBackgroundReview({
        toolCallCount: input.toolCallCount,
        userMessage: input.userMessage,
        assistantMessage: input.assistantMessage,
        skillsUsed: input.skillsUsed,
        enabled: true,
        sourceSessionId: input.sid,
        autopsy: await newAutopsyFindings(),
    }, { emit });
};

/** Safe to call after every turn: the Dream checks for itself whether it is due, and runs once at a time. */
export const maybeRunMemoryDreamIfDue = async (): Promise<DreamRunResult | null> => {
    if (!getHarnessSettings().memoryDreamEnabled) return null;
    return runMemoryDream();
};
