/**
 * Looks once a day for a mistake that keeps coming back in finished trades, and proposes one new line for the risk
 * rules of the prompt. The trader decides on a card in the Journal. Nothing here changes a prompt.
 */

import { PROMPT_REGISTRY } from '../../../constants/promptRegistry';
import type { LoggedTrade } from '../../../types/trade';
import { getActiveUsername } from '../../../utils/activeUser';
import { devLog } from '../../../utils/devLog';
import { getPrompt } from '../../infrastructure/PromptOverrideService';
import {
    collectMarketSchemaFacts, findMarketSchemaFile, learnedSchemaTraps, syncMarketSchema,
} from '../../learning/MarketSchemaService';
import { readSignals } from '../../signals/signalLedger';
import { listFinishedTrades, type FinishedTrade } from './finishedTrades';
import { baselineHitRate, measureRevision } from './measure';
import { countMistakes, findRepeatedMistakes, type RepeatedMistake } from './repeatedMistakes';
import { RULE_FOR } from './ruleLines';
import { loadState, saveState } from './store';
import { TARGET_PROMPT_ID, type PromptRevision, type PromptRevisionState } from './types';

const PASS_INTERVAL_MS = 24 * 3600_000;
const MAX_EVIDENCE = 6;
/** Market notes that one run may add. */
const MAX_NEW_NOTES = 3;

/** A file made after the trade was missing when it mattered. */
const hadMarketNotes = (coin: string, at: number): boolean => {
    if (!/[A-Za-z0-9_-]/.test(coin)) return true; // No coin was named.
    try {
        return (findMarketSchemaFile(coin)?.createdAt ?? Infinity) <= at;
    } catch {
        return true; // A notebook that can't be read is no mistake of the trade.
    }
};

/** Writes the missing market notes right away. The new rule still waits for the trader. */
const addMissingNotes = async (finished: FinishedTrade[], trades: LoggedTrade[], username: string): Promise<void> => {
    const coins = new Set(finished.filter(t => !t.won && t.schemaPresentAtDecision === false).map(t => t.coin));
    for (const coin of [...coins].filter(c => c.length >= 2).slice(0, MAX_NEW_NOTES)) {
        try {
            const facts = await collectMarketSchemaFacts(coin);
            await syncMarketSchema(coin, { ...facts, traps: learnedSchemaTraps(coin, trades) }, username);
        } catch (e) {
            console.warn('[PromptRevision] could not write market notes for', coin, e instanceof Error ? e.message : e);
        }
    }
};

/** Whether the trader refused this text before. Also true when that can't be read, or a refused idea could come back. */
const wasRefused = async (kind: string, after: string, username: string): Promise<boolean> => {
    try {
        const { isRejectedFingerprint } = await import('../../learning/rejectedFingerprints');
        return await isRejectedFingerprint({ kind: `o150:${kind}`, target: TARGET_PROMPT_ID, content: after }, username);
    } catch (e) {
        console.warn('[PromptRevision] the refused ideas could not be read, so no proposal was made:', e instanceof Error ? e.message : e);
        return true;
    }
};

const asPercent = (rate: number): string => `${(rate * 100).toFixed(0)}%`;

const reasonText = ({ kind, evidence, sessionSpread: days, recipeStats }: RepeatedMistake, baseline: PromptRevision['baseline']): string => {
    const where = days.length > 1 ? `across ${days.length} sessions (${days.join(', ')})` : `in session ${days[0]}`;
    return [
        `${RULE_FOR[kind].why} ${evidence.length} recent failures of this kind ${where} (newest: ${evidence[0].fact}).`,
        recipeStats && `The ${recipeStats.recipeId} recipe hit ${asPercent(recipeStats.hitRate)} over ${recipeStats.fills} fills vs the window's ${asPercent(recipeStats.baseRate)}.`,
        baseline.hitRate !== null
            ? `Baseline hit rate over the same window: ${asPercent(baseline.hitRate)} (${baseline.samples} fills).`
            : 'No resolved fills in the window yet — the holdout will grade the revision once signals resolve.',
    ].filter(Boolean).join(' ');
};

/** One run, without a model. Null when nothing was due or nothing changed. */
export const runPromptRevisionPass = async (
    username: string = getActiveUsername(), trades: LoggedTrade[] = [], now = Date.now(),
): Promise<PromptRevisionState | null> => {
    if (!username) return null;
    const state = await loadState(username);
    if (now - Date.parse(state.lastPassAt) < PASS_INTERVAL_MS) return null;
    state.lastPassAt = new Date(now).toISOString();
    const signals = readSignals(username);

    // One proposal at a time. An approved one is measured until the trader ends it.
    if (state.proposal && state.proposal.status !== 'dismissed') {
        const wasMeasured = state.proposal.status !== 'pending' && measureRevision(state, state.proposal, signals);
        await saveState(username, state);
        return wasMeasured ? state : null;
    }

    const finished = listFinishedTrades(trades, signals, now, hadMarketNotes);
    const mistake = findRepeatedMistakes(finished)[0];
    const prompt = PROMPT_REGISTRY.find(p => p.id === TARGET_PROMPT_ID);
    if (!mistake || !prompt) {
        await saveState(username, state);
        return null;
    }
    if (mistake.kind === 'schema-gap') await addMissingNotes(finished, trades, username);

    const before = getPrompt(TARGET_PROMPT_ID, prompt.fallback);
    const after = `${before.trimEnd()}\n\n${RULE_FOR[mistake.kind].rule}`;
    if (await wasRefused(mistake.kind, after, username)) return state;

    const baseline = baselineHitRate(signals, now);
    const won = finished.filter(t => t.won).length;
    state.proposal = {
        id: `harness-opt-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        status: 'pending',
        kind: mistake.kind,
        promptId: TARGET_PROMPT_ID,
        before,
        after,
        reason: reasonText(mistake, baseline),
        evidence: mistake.evidence.slice(0, MAX_EVIDENCE),
        createdAt: new Date(now).toISOString(),
        baseline,
        diagnosis: {
            sessions: new Set(finished.map(t => t.sessionKey)).size,
            fills: finished.length,
            won,
            lost: finished.length - won,
            kindCounts: countMistakes(finished),
            sessionSpread: mistake.sessionSpread,
        },
    };
    await saveState(username, state);
    devLog('[PromptRevision] proposed:', mistake.kind, mistake.evidence.length, 'failures');
    return state;
};
