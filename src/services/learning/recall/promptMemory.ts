/**
 * The memory a prompt gets about a setup. The blocks share one size limit and are added in order of importance. A model
 * that wants more calls the `recall` tool.
 */

import type { LoggedTrade } from '../../../types';
import { getActiveUsername } from '../../../utils/activeUser';
import { clipNote } from '../../../utils/harnessMarks';
import { dedupeInjectionBlocks } from '../../../utils/memoryInjectionDedup';
import { briefFingerprint } from '../../../utils/recentTradesBrief';
import { charsForTokens, windowBudgetTokens } from '../../../utils/tokenEstimate';
import { lastEditedNote, rankedMatchedSkills, skillIndexLine } from './matchSkills';
import {
    cap,
    diaryDigestBlock,
    identityBlock,
    marketSchemaBlock,
    recentTradesBlock,
    recurringMistakeBlock,
    riskRulesBlock,
    similarTradesBlock,
} from './memoryBlocks';
import type { MemoryRetrievalQuery } from './memoryQuery';

/** Memory may use this share of the model's context window, within these two limits. */
const WINDOW_SHARE = 0.02;
const MAX_TOKENS = 900;
const MIN_CHARS = 900;

/** How many characters of memory a prompt may get. */
export const notebookSliceChars = (contextWindowTokens?: number): number =>
    Math.max(MIN_CHARS, charsForTokens(windowBudgetTokens(WINDOW_SHARE, MAX_TOKENS, contextWindowTokens)));

export interface RetrievedMemorySource {
    path: string;
    kind: 'identity' | 'skill' | 'playbook' | 'diary' | 'rules' | 'similar' | 'schema';
}

type MemoryBlock = RetrievedMemorySource & { text: string };

/** The best matching skill as one line. The model opens the full text itself, with `skill_view` or `recall`. */
const skillBlock = (query?: MemoryRetrievalQuery, asOfMs?: number): MemoryBlock[] => {
    const skill = rankedMatchedSkills(query, asOfMs)[0]?.skill;
    if (!skill) return [];
    const path = `skills/${skill.slug}`;
    return [{ path, kind: 'skill', text: `[${path}] ${skillIndexLine(skill)} (${lastEditedNote(skill)})` }];
};

/** The blocks about the trader and this setup, most important first. */
const setupBlocks = (query?: MemoryRetrievalQuery, asOfMs?: number): MemoryBlock[] => {
    const coin = (query?.coin ?? '').toUpperCase();
    return [
        { path: 'profile/memory', kind: 'identity', text: identityBlock() },
        ...skillBlock(query, asOfMs),
        { path: 'rules/risk-rules', kind: 'rules', text: riskRulesBlock() },
        { path: 'rules/recurring-mistakes', kind: 'rules', text: recurringMistakeBlock(query) },
        { path: `market-schema/${coin}`, kind: 'schema', text: marketSchemaBlock(query) },
        { path: `trader-diary/${coin}`, kind: 'diary', text: diaryDigestBlock(query) },
    ];
};

const recentTrades = (trades?: LoggedTrade[], asOfMs?: number): MemoryBlock =>
    ({ path: 'journal/recent-form', kind: 'similar', text: recentTradesBlock(trades, asOfMs) });

/** Where August has something about this setup, whether or not it fits in the prompt. */
export const listRetrievedMemorySources = (
    query?: MemoryRetrievalQuery,
    trades?: LoggedTrade[],
): RetrievedMemorySource[] => {
    const blocks: MemoryBlock[] = [
        ...setupBlocks(query),
        { path: 'journal/similar-trades', kind: 'similar', text: similarTradesBlock(query, trades) },
        recentTrades(trades),
    ];
    return blocks.filter(b => b.text).map(({ path, kind }) => ({ path, kind }));
};

export interface MemoryContextOptions {
    /** Save a record that the model saw these blocks. Set it only when the text is really sent to a model. */
    recordInjections?: boolean;
    /** Saved on that record, to find it again from the answer or trade it led to. */
    runId?: string;
    /** For a replay (epoch ms): leaves out skills and trades from after this time. */
    asOfMs?: number;
    /** The model's context window, in tokens. */
    contextWindowTokens?: number;
}

type InjectedBlock = { path: string; kind: string; chars: number; fingerprint?: string };

const recordInjection = async (coin: string | undefined, sources: InjectedBlock[], runId?: string): Promise<void> => {
    try {
        const { recordMemoryInjection } = await import('../MemoryInjectionService');
        await recordMemoryInjection(getActiveUsername(), {
            stage: 'opening',
            audience: 'analyst',
            coin,
            sources,
            runId,
        });
    } catch { /* the prompt matters more than the record */ }
};

/** The memory text for a prompt, or empty when nothing is known. */
export const getMemoryFilesContext = (
    query?: MemoryRetrievalQuery,
    trades?: LoggedTrade[],
    options?: MemoryContextOptions,
): string => {
    const budget = notebookSliceChars(options?.contextWindowTokens);
    const shown: string[] = [];
    const injected: InjectedBlock[] = [];
    let used = 0;
    let leftOut = 0;
    for (const { path, kind, text } of [
        ...setupBlocks(query, options?.asOfMs),
        recentTrades(trades, options?.asOfMs),
    ]) {
        if (!text) continue;
        if (used >= budget) {
            leftOut += text.length;
            continue;
        }
        const fitted = cap(text, budget - used);
        shown.push(fitted);
        used += fitted.length;
        leftOut += Math.max(0, text.length - fitted.length);
        injected.push({
            path,
            kind,
            chars: fitted.length,
            // Tells apart which list of trades this run saw.
            ...(path === 'journal/recent-form' ? { fingerprint: briefFingerprint(text) } : {}),
        });
    }
    if (shown.length === 0) return '';

    if (options?.recordInjections === true) void recordInjection(query?.coin, injected, options.runId);

    const parts = [shown.join('\n\n')];
    if (leftOut > 0) {
        parts.push(clipNote({
            source: 'notebook memory',
            kept: used,
            total: used + leftOut,
            guidance: 'treat the absence above as "not injected", NOT as '
                + '"no lesson exists" — the recall tool can retrieve more',
        }));
    }

    return `═══════════════════════════════════════════════════════════════
📓 MY MEMORY (what matches THIS setup — not a blank slate)
═══════════════════════════════════════════════════════════════
Do not contradict a confirmed rule without strong new evidence. Need more
history? Call the recall tool with this setup's coin/topic.
═══════════════════════════════════════════════════════════════
${dedupeInjectionBlocks(parts).blocks.join('\n\n---\n\n')}`;
};
