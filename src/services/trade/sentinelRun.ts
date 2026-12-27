/**
 * Decides what to do when a watched line or price level is hit. The model classifies the event from a small
 * packet that holds no chat; when it may not or cannot answer, fixed rules do.
 *
 * An alert waits in a queue until the chat is idle. Tidying a drawing happens without a message.
 */
import { removeAgentDrawing } from './agentDrawings';
import { appendAutonomyRecord } from './autonomyLedger';
import {
    backgroundCallRefusal, noteProviderError, noteProviderSuccess, recordCall, resolveBackgroundSeat,
} from './autonomySettings';
import {
    buildSentinelPromptPacket, deterministicSentinelEvaluate, enqueueSentinelNotice, formatSentinelNoticeForHarness,
    parseSentinelDecision,
    type SentinelDecision, type SentinelMinimalContext, type SentinelNotice, type SentinelTriggerEvent,
} from './sentinelLoop';

/** One coin asks the model at most this often, so a price that sits on a line cannot use up the hourly limit. */
const SYMBOL_COOLDOWN_MS = 90_000;

/** The chart the event came from. */
interface SentinelChart {
    sessionId?: string;
    drawings?: ReadonlyArray<{ id: string; shortId?: string; origin?: string }>;
}

export interface SentinelRunResult {
    decision: SentinelDecision;
    /** False when the fixed rules answered. */
    modelRan: boolean;
    /** The alert that was queued, when there is one. */
    notice?: SentinelNotice;
}

const cooldownUntil = new Map<string, number>();

/** The model's decision, or null when there is no model or it failed. */
const askModel = async (trigger: SentinelTriggerEvent, context: SentinelMinimalContext): Promise<SentinelDecision | null> => {
    const seat = await resolveBackgroundSeat();
    if (!seat) return null;
    const packet = buildSentinelPromptPacket(trigger, context);
    try {
        const raw = await seat.complete(packet.userPayload, packet.systemInstruction, { maxTokens: 300, temperature: 0.1 });
        await recordCall();
        const decision = parseSentinelDecision(raw);
        noteProviderSuccess();
        return decision;
    } catch {
        noteProviderError();
        return null;
    }
};

/** Removes the drawing the decision names, but only when August drew it. Naming one of the trader's does nothing. */
const tidyDrawing = async (symbol: string, decision: SentinelDecision, chart: SentinelChart = {}): Promise<void> => {
    const name = decision.drawingShortId;
    const drawing = name ? chart.drawings?.find(d => (d.shortId ?? d.id) === name) : undefined;
    if (!chart.sessionId || !name || drawing?.origin !== 'agent') return;
    await removeAgentDrawing(chart.sessionId, symbol, { id: drawing.id, name }, decision.reason ?? decision.summary)
        .catch(() => { /* the drawing stays; the next event may try again */ });
};

const queueAlert = (trigger: SentinelTriggerEvent, decision: SentinelDecision): SentinelNotice => {
    const notice: SentinelNotice = {
        id: `sent-auto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        symbol: trigger.symbol,
        sid: trigger.sid,
        decision,
        signalText: formatSentinelNoticeForHarness(trigger.symbol, decision),
        createdAt: Date.now(),
    };
    enqueueSentinelNotice(notice);
    appendAutonomyRecord({ subsystem: 'sentinel', summary: decision.summary, undo: { kind: 'none' } });
    return notice;
};

/**
 * With August paused, over its hourly limit, backing off after an error or cooling down on this coin, no model is
 * asked and no drawing is touched. The trader set the watch, so an alert still reaches them.
 */
export const evaluateSentinelTrigger = async (
    trigger: SentinelTriggerEvent,
    context: SentinelMinimalContext,
    chart?: SentinelChart,
): Promise<SentinelRunResult> => {
    const mayAct = !(await backgroundCallRefusal()) && (cooldownUntil.get(trigger.symbol) ?? 0) <= Date.now();
    if (mayAct) cooldownUntil.set(trigger.symbol, Date.now() + SYMBOL_COOLDOWN_MS);
    const answer = mayAct ? await askModel(trigger, context) : null;
    const decision = answer ?? deterministicSentinelEvaluate(trigger);
    const result: SentinelRunResult = { decision, modelRan: answer !== null };
    if (decision.action === 'SILENT_DISMISS') return result;
    if (decision.action === 'SILENT_MAINTAIN') {
        if (mayAct) await tidyDrawing(trigger.symbol, decision, chart);
        return result;
    }
    return { ...result, notice: queueAlert(trigger, decision) };
};

export const __resetSentinelRunForTests = (): void => cooldownUntil.clear();
