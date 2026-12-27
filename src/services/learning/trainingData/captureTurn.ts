/** Records one finished chat turn, when the trader has turned recording on. */
import type { ToolAction } from '../../../types/message';
import { isDesktopShell } from '../../infrastructure/runtimePlatform';
import type { DecisionSnapshot, TrainingCaptureRecord } from './captureRecord';
import { isCaptureEnabled, readCorpus, TRAINING_CAPTURE_MAX_RECORDS, withCaptureLock, writeCorpus } from './captureStore';
import { normalizeEvidence, type CapturedEvidence } from './decisionEvidence';
import { sanitizeToolTrajectory, type CapturedToolStep } from './redactSecrets';

// `toolTurn` loads this file only when it needs it, and uses these too.
export { isCaptureEnabled, noteCaptureFailure } from './captureStore';

/** Longest text kept per field. A longer one is cut and the record says so. */
const MAX_TEXT_CHARS = 80_000;

export interface TurnCaptureInput {
    surface: 'dock' | 'chat';
    symbol: string | null;
    model: { provider: string; model: string } | null;
    effort: string | null;
    userText: string;
    finalText: string;
    reasoning: string;
    toolEvents: string[];
    toolTrajectory?: CapturedToolStep[];
    evidence?: CapturedEvidence[];
    actions: ToolAction[];
    planId: string | null;
    playbookId?: string | null;
    snapshot: DecisionSnapshot | null;
}

export type CaptureResult =
    | { ok: true; recordCount: number }
    | { ok: false; reason: 'disabled' | 'desktop-only' | 'cap' | 'store-failed' };

const clip = (text: string): { text: string; clipped: boolean } =>
    text.length <= MAX_TEXT_CHARS
        ? { text, clipped: false }
        : { text: `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated for corpus size]`, clipped: true };

/** Never throws: a failed recording must not break the turn it was recording. */
export const captureTurn = async (input: TurnCaptureInput): Promise<CaptureResult> => {
    if (!isCaptureEnabled()) return { ok: false, reason: 'disabled' };
    if (!isDesktopShell()) return { ok: false, reason: 'desktop-only' };
    return withCaptureLock(async () => {
        try {
            const read = await readCorpus();
            if (!read.ok) return { ok: false, reason: 'store-failed' };
            const corpus = read.corpus;
            if (corpus.records.length >= TRAINING_CAPTURE_MAX_RECORDS) {
                corpus.refusedOnce = true;
                const capped = await writeCorpus(corpus);
                return capped.ok
                    ? { ok: false, reason: 'cap' }
                    : { ok: false, reason: 'store-failed' };
            }
            const parts = [
                clip(input.userText),
                clip(input.finalText),
                clip(input.reasoning),
            ];
            const evidence = normalizeEvidence(input.evidence);
            const record: TrainingCaptureRecord = {
                v: 1,
                at: new Date().toISOString(),
                kind: 'turn',
                surface: input.surface,
                symbol: input.symbol,
                model: input.model,
                effort: input.effort,
                userText: parts[0].text,
                finalText: parts[1].text,
                reasoning: parts[2].text,
                toolEvents: input.toolEvents.slice(-40),
                ...(input.toolTrajectory && input.toolTrajectory.length > 0
                    ? { toolTrajectory: sanitizeToolTrajectory(input.toolTrajectory) }
                    : {}),
                ...(evidence.length > 0 ? { evidence } : {}),
                actions: input.actions,
                planId: input.planId,
                playbookId: input.playbookId ?? null,
                snapshot: input.snapshot,
                truncated: parts.some(p => p.clipped),
            };
            corpus.records.push(record);
            const res = await writeCorpus(corpus);
            if (!res.ok) return { ok: false, reason: 'store-failed' };
            return { ok: true, recordCount: corpus.records.length };
        } catch {
            return { ok: false, reason: 'store-failed' };
        }
    });
};
