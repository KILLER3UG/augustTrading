/**
 * What the notebook and the journal know about the setup in this prompt: matching
 * notes and skills, bot memory, the record on similar setups, the record in this
 * regime, and recent lessons. Each block has its own size budget.
 */

import { extractLessonFromPostMortem } from '../../services/learning/notebook/postMortemLesson';
import { mineCoinFromPrompt, mineDirectionFromPrompt, minePatternFromPrompt } from '../../utils/patternMining';
import { getMemoryFilesContext } from '../../services/learning/recall/promptMemory';
import type { MemoryRetrievalQuery } from '../../services/learning/recall/memoryQuery';
import { listRetrievedMemorySources, type RetrievedMemorySource } from '../../services/learning/recall/promptMemory';
import { getBotMemoryContext } from '../../services/bots/BotMemoryService';
import { BOT_MEMORY_TOTAL_CHAR_BUDGET } from '../../services/bots/botMemoryBudget';
import { clipNote } from '../../utils/harnessMarks';
import { baseOf } from '../../utils/symbol';
import { buildRegimeWeightingContext } from '../../services/learning/trackRecord/modelsByRegime';
import { buildSimilarSetupsContext } from '../../services/learning/trackRecord/similarSetups';
import type { HybridDataPacket } from '../../services/analysis/HybridIntelligenceService';
import type { LoggedTrade } from '../../types';
import { getBots } from '../../services/agents/agentRoster';

// Shared by all bots together, so bot memory cannot crowd out the notebook.
const BOT_MEMORY_TOTAL_CAP = BOT_MEMORY_TOTAL_CHAR_BUDGET;

// The bots mine prompts the same way and may not import from hooks, so the code
// lives in utils/patternMining.ts.
export { minePatternFromPrompt };

export interface PipelineMemoryContext {
    /** The setup the notebook was searched for. */
    memoryQuery: MemoryRetrievalQuery;
    detectedLearningCoin?: string;
    pendingDirection: 'Long' | 'Short' | 'Neutral';
    pendingPattern?: string;
    botMemoryContext: string;
    /** Notebook slice and bot memory. The profile index is not here: the system
     *  prompt already carries it (`surfacePromptWith`). */
    memoryFilesContext: string;
    memoryRetrieved: RetrievedMemorySource[];
    similarSetupsContext: string;
    regimeWeightingContext: string;
    lossPrimingRows: Array<{
        outcome: string | undefined;
        keyLesson: string;
        coin?: string;
        direction?: string;
        timestamp?: string;
    }>;
    /** The replay cutoff used, if any. Absent on a live run. */
    asOfMs?: number;
    /** Which optional blocks this kind of request reads. */
    recipe: MemorySliceRecipe;
}

// ─── Slice recipes ──────────────────────────────────────────────────────────

/** The kind of request. */
export type MemorySliceRecipeId = 'scan' | 'plan' | 'review';

export interface MemorySliceRecipe {
    id: MemorySliceRecipeId;
    /** One line for the logs. */
    label: string;
    /** The coin's last post-mortem. */
    includeDiagnosisBrief: boolean;
    /** The journal's win rate and EV for this setup. */
    includeSimilarSetups: boolean;
    /** The model's record in the current regime. */
    includeRegimeWeighting: boolean;
    /** Each provider's past accuracy. Only a trade plan weighs it. */
    includeLearningInjection: boolean;
}

/** `plan` reads everything. The recipe id is saved on each answer and signal, so
 *  results can be compared by recipe. */
export const MEMORY_SLICE_RECIPES: Record<MemorySliceRecipeId, MemorySliceRecipe> = {
    scan: {
        id: 'scan',
        label: 'an ordinary desk read',
        includeDiagnosisBrief: false,
        includeSimilarSetups: true,
        includeRegimeWeighting: true,
        includeLearningInjection: false,
    },
    plan: {
        id: 'plan',
        label: 'a full analysis / a presented plan',
        includeDiagnosisBrief: true,
        includeSimilarSetups: true,
        includeRegimeWeighting: true,
        includeLearningInjection: true,
    },
    review: {
        id: 'review',
        label: 'a review pass over settled history',
        includeDiagnosisBrief: true,
        includeSimilarSetups: true,
        includeRegimeWeighting: true,
        includeLearningInjection: false,
    },
};

export const sliceRecipeFor = (taskContext?: MemorySliceRecipeId): MemorySliceRecipe =>
    (taskContext && MEMORY_SLICE_RECIPES[taskContext]) || MEMORY_SLICE_RECIPES.scan;

/** The prompt block for recent closed trades on this setup, newest first.
 *  Empty when there are none. */
export const formatLossPrimingContext = (
    rows: PipelineMemoryContext['lossPrimingRows'],
): string => {
    const shortDate = (iso?: string): string => {
        if (!iso) return '';
        const ms = Date.parse(iso);
        return Number.isFinite(ms)
            ? new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
            : '';
    };
    const lines = rows.map(r => {
        const head = [shortDate(r.timestamp), r.coin ?? '?', r.direction ?? '?', r.outcome ?? '']
            .filter(Boolean)
            .join(' · ');
        return r.keyLesson ? `- ${head} — ${r.keyLesson}` : `- ${head}`;
    });
    if (lines.length === 0) return '';
    return [
        ' **RECENT CLOSED TRADES ON THIS SETUP (your own logged outcomes, newest first):**',
        ...lines,
        '',
        'These are REAL outcomes the user logged — let them check your direction and confidence.',
        'They are context, not a veto: the current setup\'s own evidence always wins.',
    ].join('\n');
};

export const assemblePipelineMemoryContext = async (
    effectiveInput: string,
    loggedTrades: LoggedTrade[],
    freshHybridData: HybridDataPacket | null | undefined,
    runId?: string,
    /** Replay cutoff (epoch ms): journal blocks use only what was known by then. */
    asOfMs?: number,
    /** Sizes the notebook slice. Omitted: the default window. */
    contextWindowTokens?: number,
    /** False withholds the notebook slice and bot memory. */
    memoryEnabled?: boolean,
    /** Selects the recipe. Defaults to `scan`. */
    taskContext?: MemorySliceRecipeId,
): Promise<PipelineMemoryContext> => {
    const recipe = sliceRecipeFor(taskContext);
    const detectedLearningCoin = mineCoinFromPrompt(effectiveInput);
    const pendingDirection = mineDirectionFromPrompt(effectiveInput);
    const pendingPattern = minePatternFromPrompt(effectiveInput);
    const memoryOff = memoryEnabled === false;

    const memoryQuery: MemoryRetrievalQuery = {
        coin: detectedLearningCoin,
        direction: pendingDirection,
        family: pendingPattern,
        pattern: pendingPattern,
        regime: freshHybridData?.regime?.regime,
    };
    const botMemoryContext = await (async () => {
        try {
            const allBots = getBots();
            if (!allBots.length) return '';
            // Coins in this journal, so a lesson about another coin is recognised as one.
            const knownCoins = [...new Set(
                (loggedTrades ?? [])
                    .map(t => t?.analysis?.coinName)
                    .filter((a): a is string => typeof a === 'string' && a.length >= 2),
            )];
            const botQuery = { ...memoryQuery, knownCoins };
            // An 'isolated' bot keeps its notes to itself. Never merge them here.
            const shareable = allBots.filter(b => b?.id && (b.memoryScope ?? 'global') === 'global');
            if (shareable.length === 0) return '';
            // Split the budget evenly, so the first bots cannot use it all.
            const perBot = Math.max(200, Math.ceil(BOT_MEMORY_TOTAL_CAP / shareable.length));
            const seen = new Set<string>();
            const contexts: string[] = [];
            let used = 0;
            for (const bot of shareable) {
                if (seen.has(bot.id)) continue;
                seen.add(bot.id);
                const ctx = getBotMemoryContext(bot.id, botQuery, perBot);
                if (!ctx) continue;
                if (used >= BOT_MEMORY_TOTAL_CAP) break;
                const room = BOT_MEMORY_TOTAL_CAP - used;
                // Tell the model how much was cut.
                const clipped = ctx.length > room
                    ? `${ctx.slice(0, room).trimEnd()}\n${clipNote({ source: 'merged bot memory', kept: room, total: used + ctx.length })}`
                    : ctx;
                contexts.push(clipped);
                used += clipped.length;
            }
            return contexts.join('\n\n---\n\n');
        } catch { return ''; }
    })();
    const memoryFilesContext = memoryOff
        ? ''
        : [getMemoryFilesContext(memoryQuery, loggedTrades, { runId, asOfMs, contextWindowTokens }), botMemoryContext].filter(Boolean).join('\n\n---\n\n');
    const memoryRetrieved = listRetrievedMemorySources(memoryQuery, loggedTrades);

    const similarSetupsContext = buildSimilarSetupsContext(
        { coinName: detectedLearningCoin, direction: pendingDirection, detectedPatternFamily: pendingPattern },
        loggedTrades,
        freshHybridData?.regime?.regime,
        asOfMs
    );
    const regimeWeightingContext = buildRegimeWeightingContext(
        loggedTrades,
        freshHybridData?.regime?.regime
    );

    // The journal stores pairs ("BTCUSDT") and prompts name coins ("BTC"), so
    // compare base assets. With a cutoff, a lesson counts from when it was written.
    const lossPrimingRows = loggedTrades
        .filter(t => (t.outcome === 'WIN' || t.outcome === 'LOSS')
            && (!detectedLearningCoin
                || (typeof t.analysis?.coinName === 'string'
                    && baseOf(t.analysis.coinName) === baseOf(detectedLearningCoin)))
            && (pendingDirection === 'Neutral' || t.analysis?.direction === pendingDirection)
            && (asOfMs === undefined || Date.parse(t.postMortemCreatedAt ?? t.timestamp) <= asOfMs))
        .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
        .slice(0, 6)
        .map(t => {
            let lesson = '';
            try { lesson = extractLessonFromPostMortem(t.postMortem || ''); } catch { /* optional */ }
            return {
                outcome: t.outcome as string | undefined,
                keyLesson: lesson,
                coin: t.analysis?.coinName,
                direction: t.analysis?.direction,
                timestamp: t.timestamp,
            };
        });

    return {
        memoryQuery,
        detectedLearningCoin,
        pendingDirection,
        pendingPattern,
        botMemoryContext,
        memoryFilesContext,
        memoryRetrieved,
        similarSetupsContext,
        regimeWeightingContext,
        lossPrimingRows,
        asOfMs,
        recipe,
    };
};
