/**
 * Writes the post-mortem of each closed tracked trade with one model call.
 *
 * The queue is saved after every item, so nothing is lost when the app closes. A failed call is tried up to
 * `MAX_DIAGNOSIS_ATTEMPTS` times. After that a refusal is stored, so the record shows why there is no lesson.
 */

import type { LoggedTrade } from '../../types/trade';
import type { SignalRow } from '../../types/signal';
import type {
    DiagnosisOutcome,
    DiagnosisQueueItem,
    DiagnosisRefusal,
    TrackedDiagnosis,
    TrackedPosition,
} from '../../types/tracking';
import { parseTrackedDiagnosisAnswer } from '../../schemas/tracking';
import { getActiveUsername } from '../../utils/activeUser';
import { extractAndParseJson } from '../../utils/jsonUtils';
import { sanitizeAIResponse } from '../../utils/sanitizers';
import { getPrompt, promptCorpusVersion } from '../infrastructure/PromptOverrideService';
import { resolveMemoryConfig } from '../learning/MemoryModelService';
import { sendChatRequest } from '../providers/GenericProviderService';
import { effortForTask } from '../providers/reasoningControls';
import { TASK_BUDGETS } from '../providers/taskBudgets';
import { readSignals } from '../signals/signalLedger';
import { collectDiagnosisContext } from './diagnosisContext';
import {
    auditPostMortemForHindsightLeak,
    authoritativeOutcome,
    diagnosisIsTentative,
    diagnosisPacket,
    fnv1a,
    refusalDiagnosis,
    renderDiagnosisPostMortem,
} from './diagnosisPacket';
import { DIAGNOSIS_PROMPT_ID, POST_MORTEM_DIAGNOSIS_FALLBACK } from './diagnosisPrompt';
import { MAX_DIAGNOSIS_ATTEMPTS, requeueStaleDiagnoses, selectDiagnosisBatch } from './diagnosisQueue';
import {
    applyJournalDiagnosis,
    hasJournalOutcomeBridge,
    readJournalTrade,
    recordJournalSettlement,
} from './journalOutcomeBridge';
import {
    readDiagnoses,
    readDiagnosisQueue,
    readTrackedPositions,
    saveDiagnosis,
    saveTrackedPosition,
    writeDiagnosisQueue,
} from './positionStore';

const DIAGNOSIS_TIMEOUT_MS = 60_000;
/** The highest confidence a diagnosis can have when its record has gaps or disagrees with the model. */
const TENTATIVE_CONFIDENCE_CAP = 50;

type ProviderConfig = NonNullable<Awaited<ReturnType<typeof resolveMemoryConfig>>>;
type CollectedContext = Awaited<ReturnType<typeof collectDiagnosisContext>>;

interface DiagnosisPassResult {
    attempted: number;
    diagnosed: number;
    refused: number;
    failed: number;
    /** Items left for a later pass, for example because no model is set up. */
    deferred: number;
}

/** What one pass shares between its items. Queue items are changed in place and saved with the whole queue. */
interface DiagnosisPass {
    username: string;
    now: number;
    queue: DiagnosisQueueItem[];
    result: DiagnosisPassResult;
}

/** One trade to diagnose, with the facts the model reads. */
interface DiagnosisCase {
    item: DiagnosisQueueItem;
    position: TrackedPosition;
    outcome: DiagnosisOutcome;
    journalRow: LoggedTrade | null;
    signalRow: SignalRow | null;
}

const emptyResult = (): DiagnosisPassResult => ({
    attempted: 0,
    diagnosed: 0,
    refused: 0,
    failed: 0,
    deferred: 0,
});

// ─── Queue states ──────────────────────────────────────────────────────────

const saveQueue = async (pass: DiagnosisPass): Promise<void> => {
    const wrote = await writeDiagnosisQueue(pass.username, pass.queue);
    if (!wrote.ok) console.warn('[Diagnosis] queue write failed:', wrote.error);
};

const finish = async (
    pass: DiagnosisPass,
    item: DiagnosisQueueItem,
    count: 'diagnosed' | 'refused',
    at = pass.now,
): Promise<void> => {
    item.status = 'done';
    item.finishedAt = at;
    await saveQueue(pass);
    pass.result[count] += 1;
};

const fail = async (pass: DiagnosisPass, item: DiagnosisQueueItem, error: string | undefined): Promise<void> => {
    item.status = 'failed';
    item.attempts += 1;
    item.lastError = error;
    await saveQueue(pass);
    pass.result.failed += 1;
};

/** Store why there is no lesson and finish the item. */
const refuse = async (
    pass: DiagnosisPass,
    item: DiagnosisQueueItem,
    position: TrackedPosition | null,
    outcome: DiagnosisOutcome,
    reason: DiagnosisRefusal,
    detail: string,
    options: { context?: CollectedContext; recordInJournal?: boolean } = {},
): Promise<void> => {
    const refusal = refusalDiagnosis(item, position, outcome, reason, detail);
    await saveDiagnosis(pass.username, refusal);
    if (position) {
        await saveTrackedPosition(pass.username, withDiagnosis(position, refusal.id, options.context));
        if (options.recordInJournal && position.source === 'journal') await recordJournalSettlement(position.sourceId);
    }
    await finish(pass, item, 'refused');
};

const withDiagnosis = (position: TrackedPosition, id: string, context?: CollectedContext): TrackedPosition => ({
    ...position,
    diagnosisId: id,
    ...(context ? { context: context.points, contextDownsampled: context.downsampled } : {}),
});

// ─── Steps for one item ────────────────────────────────────────────────────

/** The diagnosis is already stored, so only link it and finish the journal write. It never pays for a second call. */
const applyStoredDiagnosis = async (
    pass: DiagnosisPass,
    item: DiagnosisQueueItem,
    position: TrackedPosition | undefined,
    existing: TrackedDiagnosis,
): Promise<void> => {
    if (position && !position.diagnosisId) {
        await saveTrackedPosition(pass.username, withDiagnosis(position, existing.id));
    }
    const count = existing.refusal ? 'refused' : 'diagnosed';
    if (position?.source === 'journal' && hasJournalOutcomeBridge() && readJournalTrade(position.sourceId)) {
        const applied = existing.refusal
            ? await recordJournalSettlement(position.sourceId)
            : await applyJournalDiagnosis(position.sourceId, existing, renderDiagnosisPostMortem(existing));
        if (!applied.ok) {
            if (item.attempts + 1 < MAX_DIAGNOSIS_ATTEMPTS) return fail(pass, item, applied.error);
            // Only the journal write is missing. Stop trying and keep the reason on the item.
            item.attempts += 1;
            item.lastError = applied.error;
        }
    }
    return finish(pass, item, count);
};

/** The facts for a trade that can be diagnosed now. Null when it was refused or must wait. */
const prepareCase = async (
    pass: DiagnosisPass,
    item: DiagnosisQueueItem,
    position: TrackedPosition | undefined,
    signalRows: ReadonlyMap<string, SignalRow>,
): Promise<DiagnosisCase | null> => {
    if (!position) {
        await refuse(pass, item, null, 'breakeven', 'malformed', 'the tracked position was pruned before diagnosis');
        return null;
    }
    const isJournal = position.source === 'journal';
    if (position.status === 'cancelled' || !position.exit || (isJournal && !hasJournalOutcomeBridge())) {
        pass.result.deferred += 1;
        return null;
    }
    const journalRow = isJournal ? readJournalTrade(position.sourceId) : null;
    if (isJournal && !journalRow) {
        await refuse(pass, item, position, 'breakeven', 'malformed', 'the journal row is no longer present');
        return null;
    }
    const signalRow = isJournal ? null : signalRows.get(position.sourceId) ?? null;
    const outcome = authoritativeOutcome(position, journalRow, signalRow);
    if (!position.tapeCoversWindow || position.barsRead < 2) {
        await refuse(
            pass, item, position, outcome, 'thin-tape',
            `the tape covers ${position.barsRead} bar(s) and does not reach the entry window`,
            { recordInJournal: true },
        );
        return null;
    }
    return { item, position, outcome, journalRow, signalRow };
};

const askModel = (config: ProviderConfig, packet: string): Promise<string> =>
    sendChatRequest(
        config,
        [
            { role: 'system', content: getPrompt(DIAGNOSIS_PROMPT_ID, POST_MORTEM_DIAGNOSIS_FALLBACK) },
            { role: 'user', content: packet },
        ],
        {
            maxTokens: TASK_BUDGETS.postMortem,
            temperature: 0.2,
            reasoningEffort: effortForTask('postMortem'),
            signal: AbortSignal.timeout(DIAGNOSIS_TIMEOUT_MS),
        },
    );

const parseJsonOrNull = (raw: string): unknown => {
    try {
        return extractAndParseJson(sanitizeAIResponse(raw || ''));
    } catch {
        return null;
    }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** True when the model answered that this trade teaches nothing. */
const declinedToTeach = (raw: unknown): boolean => {
    if (!isRecord(raw)) return false;
    const answer = raw.diagnosis ?? raw;
    return isRecord(answer) && (answer.noLesson === true || answer.noLesson === 'true' || answer.noLesson === 'yes');
};

/** Offer the lesson to the learning engine, which collects evidence before it uses one. Never fails the pass. */
const offerLesson = (diagnosis: TrackedDiagnosis): void => {
    void import('../trade/autonomyEngine')
        .then(e => e.notePostMortemLesson({
            id: diagnosis.id,
            tradeId: diagnosis.tradeId,
            lesson: diagnosis.lesson,
            when: diagnosis.when,
            action: diagnosis.action,
            source: diagnosis.source,
            outcome: diagnosis.outcome,
            createdAt: diagnosis.createdAt,
        }))
        .catch(() => { /* the engine keeps its own record */ });
};

/** Ask the model about one trade, check the answer, and store the diagnosis or the reason there is none. */
const diagnose = async (pass: DiagnosisPass, facts: DiagnosisCase, config: ProviderConfig): Promise<void> => {
    const { item, position, outcome, journalRow, signalRow } = facts;
    const context = await collectDiagnosisContext(position);
    const packet = diagnosisPacket({
        position,
        outcome,
        ...(journalRow ? { journalRow } : {}),
        ...(signalRow ? { signalRow } : {}),
        context: context.points,
    });
    const promptVersion = promptCorpusVersion();
    const refuseCase = (reason: DiagnosisRefusal, detail: string): Promise<void> =>
        refuse(pass, item, position, outcome, reason, detail, { context, recordInJournal: true });
    const lastAttempt = item.attempts + 1 >= MAX_DIAGNOSIS_ATTEMPTS;

    let raw: string;
    try {
        raw = await askModel(config, packet);
    } catch (e) {
        if (lastAttempt) return refuseCase('malformed', 'the diagnosis call failed on every attempt');
        return fail(pass, item, e instanceof Error ? e.message : String(e));
    }

    const json = parseJsonOrNull(raw);
    if (declinedToTeach(json)) {
        return refuseCase('no-lesson', 'the model declined: the record did not support a transferable lesson');
    }
    const answer = parseTrackedDiagnosisAnswer(json);
    if (!answer) {
        if (lastAttempt) {
            return refuseCase('malformed', 'the model answered, but not in the diagnosis shape, on every attempt');
        }
        return fail(pass, item, 'malformed answer');
    }
    const hindsight = auditPostMortemForHindsightLeak(answer);
    if (hindsight.leaked) {
        return refuseCase('no-lesson', hindsight.reason ?? 'forward lesson cited post-entry price path (hindsight leak)');
    }

    const tentative = diagnosisIsTentative(position) || answer.outcome !== outcome;
    const diagnosis: TrackedDiagnosis = {
        ...answer,
        id: item.id,
        tradeId: position.id,
        source: position.source,
        outcome,
        modelOutcome: answer.outcome,
        confidence: tentative ? Math.min(answer.confidence, TENTATIVE_CONFIDENCE_CAP) : answer.confidence,
        evidenceCount: 1,
        model: config.selectedModel,
        provider: config.id,
        promptVersion,
        packetHash: fnv1a(packet),
        createdAt: new Date().toISOString(),
        tentative,
    };
    const stored = await saveDiagnosis(pass.username, diagnosis);
    if (!stored.ok) return fail(pass, item, stored.error);
    offerLesson(diagnosis);
    await saveTrackedPosition(pass.username, withDiagnosis(position, diagnosis.id, context));

    if (position.source === 'journal' && hasJournalOutcomeBridge()) {
        const applied = await applyJournalDiagnosis(
            position.sourceId, diagnosis, renderDiagnosisPostMortem(diagnosis),
        );
        if (!applied.ok) return fail(pass, item, applied.error);
    }
    return finish(pass, item, 'diagnosed', Date.now());
};

// ─── The pass ──────────────────────────────────────────────────────────────

const readyConfig = async (username: string): Promise<ProviderConfig | null> => {
    const config = await resolveMemoryConfig(username).catch(() => null);
    return config?.apiKey?.trim() ? config : null;
};

const runPass = async (username: string, cap: number | undefined): Promise<DiagnosisPassResult> => {
    const result = emptyResult();
    const now = Date.now();
    const queueRead = await readDiagnosisQueue(username);
    if (!queueRead.ok) return result;
    const positionsRead = await readTrackedPositions(username);
    if (!positionsRead.ok) return result;
    const diagnosesRead = await readDiagnoses(username);
    if (!diagnosesRead.ok) return result;

    const positions = new Map(positionsRead.value.map(position => [position.id, position]));
    const diagnoses = new Map(diagnosesRead.value.map(diagnosis => [diagnosis.tradeId, diagnosis]));
    const signalRows = new Map(readSignals(username).map(row => [row.signal.id, row]));
    const queue = requeueStaleDiagnoses(queueRead.value, now);
    if (queue.some((item, index) => item.status !== queueRead.value[index]?.status)) {
        await writeDiagnosisQueue(username, queue);
    }
    const pass: DiagnosisPass = { username, now, queue, result };
    const { batch } = selectDiagnosisBatch(queue, cap);

    for (const [index, item] of batch.entries()) {
        result.attempted += 1;
        const position = positions.get(item.tradeId);
        const existing = diagnoses.get(item.tradeId);
        if (existing) {
            await applyStoredDiagnosis(pass, item, position, existing);
            continue;
        }
        const facts = await prepareCase(pass, item, position, signalRows);
        if (!facts) continue;
        const config = await readyConfig(username);
        if (!config) {
            result.deferred += batch.length - index;
            break;
        }
        await diagnose(pass, facts, config);
    }
    return result;
};

let running: Promise<DiagnosisPassResult> | null = null;

/** Work through the diagnosis queue, a few items per call. Calls made while a pass is running get that pass. */
export const runDiagnosisPass = async (
    username: string = getActiveUsername(),
    options: { cap?: number } = {},
): Promise<DiagnosisPassResult> => {
    if (running) return running;
    running = runPass(username, options.cap).finally(() => { running = null; });
    return running;
};
