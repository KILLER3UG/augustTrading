/** Every recorded turn as one JSON object per line, each with the result of its trade. */
import { readCapturedTurns } from './captureStore';

const SCHEMA_VERSION = 1;

export type CorpusExport =
    | { ok: true; jsonl: string }
    | { ok: false; reason: string };

/**
 * Turns whose trade has no result yet are included with `labeled: false`. Leaving them out would tilt the data
 * towards trades that finished.
 */
export const exportCorpusJsonl = async (
    journalRecords: Array<{ planId?: string; json: Record<string, unknown> }>,
): Promise<CorpusExport> => {
    const read = await readCapturedTurns();
    if (!read.ok) return read;
    const byPlan = new Map<string, Record<string, unknown>>();
    for (const j of journalRecords) {
        if (j.planId) byPlan.set(j.planId, j.json);
    }
    const lines: string[] = [];
    for (const r of read.records) {
        const outcome = r.planId ? byPlan.get(r.planId) : undefined;
        lines.push(JSON.stringify({
            schemaVersion: SCHEMA_VERSION,
            kind: 'turn',
            at: r.at,
            surface: r.surface,
            symbol: r.symbol,
            model: r.model,
            effort: r.effort,
            input: {
                userText: r.userText,
                toolEvents: r.toolEvents,
                ...(r.evidence && r.evidence.length > 0 ? { evidence: r.evidence } : {}),
            },
            reasoning: r.reasoning,
            output: { finalText: r.finalText, actions: r.actions, planId: r.planId, playbookId: r.playbookId },
            decisionSnapshot: r.snapshot,
            outcome: outcome ?? null,
            labeled: !!outcome,
            truncated: r.truncated,
        }));
    }
    return { ok: true, jsonl: lines.join('\n') };
};
