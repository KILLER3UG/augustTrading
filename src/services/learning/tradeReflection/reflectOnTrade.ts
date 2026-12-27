/**
 * Asks the model once what a closed trade teaches, and puts the answer on the trade as its post-mortem.
 *
 * It makes no rule and no skill. When the call fails or the answer is unusable, nothing is written: a missing lesson is
 * better than an invented one.
 */
import { parseSettlementReflection, type SettlementReflection } from '../../../schemas/learning';
import { TradeOutcome } from '../../../types/enums';
import type { LoggedTrade } from '../../../types/trade';
import { extractAndParseJson } from '../../../utils/jsonUtils';
import { tradeAdmitsTechnicalStrategyRule } from '../../../utils/rootCause';
import { sanitizeAIResponse } from '../../../utils/sanitizers';
import { getPrompt } from '../../infrastructure/PromptOverrideService';
import { sendChatRequest, type ChatMessage } from '../../providers/GenericProviderService';
import { effortForTask } from '../../providers/reasoningControls';
import { TASK_BUDGETS } from '../../providers/taskBudgets';
import { resolveMemoryConfig } from '../MemoryModelService';
import { reflectionPacket } from './reflectionPacket';
import { SETTLEMENT_REFLECTION_FALLBACK } from './reflectionPrompt';

/** A note at least this long is a real one, and is never replaced. */
const WRITTEN_NOTE_MIN_CHARS = 40;
const MAX_REMEMBERED = 2000;

type ReflectionSkipReason =
    | 'already-written'
    | 'not-a-lesson-row'
    | 'in-flight'
    | 'no-provider'
    | 'declined-or-malformed'
    | 'failed';

interface ReflectionOptions {
    username: string;
    /** The skills the model had read when it made this plan. */
    injectedSkills?: string[];
}

interface ReflectionResult {
    /** The trade, with the post-mortem when one was written. Use this one from here on, not your own copy. */
    trade: LoggedTrade;
    wrote: boolean;
    reason: ReflectionSkipReason | 'written';
}

/** Trades already asked about since the app started. Two users can have a trade with the same id. */
const askedAbout = new Set<string>();

/** False when this trade was asked about before. */
const markAsked = (username: string, tradeId: string): boolean => {
    const key = `${username}:${tradeId}`;
    if (askedAbout.has(key)) return false;
    askedAbout.add(key);
    if (askedAbout.size > MAX_REMEMBERED) askedAbout.delete([...askedAbout][0]);
    return true;
};

/**
 * The text of the post-mortem. Two readers depend on its shape: `notebook/postMortemLesson` takes the line that starts
 * with "Lesson:", which must stay a plain line, and `utils/lessonClause` splits the "When ..., do ..." sentence.
 */
export const renderPostMortem = (r: SettlementReflection, model?: string): string => [
    `Post-mortem written by the app at settlement${model ? ` (${model})` : ''}.`,
    '',
    r.whatHappened.trim(),
    '',
    `Lesson: ${r.lesson.trim()}`,
    '',
    `When ${r.when.trim()}, do ${r.action.trim()}.`,
].join('\n');

const parseAnswer = (raw: string): SettlementReflection | null => {
    try {
        return parseSettlementReflection(extractAndParseJson(sanitizeAIResponse(raw || '')));
    } catch {
        return null;
    }
};

/** Never throws. When nothing is written, the trade comes back unchanged with the reason. */
export const reflectOnClosedTrade = async (
    trade: LoggedTrade,
    { username, injectedSkills }: ReflectionOptions,
): Promise<ReflectionResult> => {
    const skip = (reason: ReflectionSkipReason): ReflectionResult => ({ trade, wrote: false, reason });

    if ((trade.postMortem ?? '').trim().length >= WRITTEN_NOTE_MIN_CHARS) return skip('already-written');
    if (trade.outcome !== TradeOutcome.WIN && trade.outcome !== TradeOutcome.LOSS) return skip('not-a-lesson-row');
    // A one-off slip or a news shock teaches nothing about the setup. A trade without a known cause does pass.
    if (!tradeAdmitsTechnicalStrategyRule(trade)) return skip('not-a-lesson-row');

    let config: Awaited<ReturnType<typeof resolveMemoryConfig>>;
    try {
        config = await resolveMemoryConfig(username);
    } catch {
        return skip('failed');
    }
    if (!config || !config.apiKey?.trim()) return skip('no-provider');

    // Marked only now, so a trade closed while no model was set up can still be reviewed later.
    if (!markAsked(username, trade.id)) return skip('in-flight');

    const model = config.selectedModel ?? '';
    try {
        const raw = await sendChatRequest(
            config,
            [
                { role: 'system', content: getPrompt('learning.settlement_reflection', SETTLEMENT_REFLECTION_FALLBACK) },
                { role: 'user', content: reflectionPacket(trade, injectedSkills) },
            ] as ChatMessage[],
            { maxTokens: TASK_BUDGETS.postMortem, temperature: 0.2, reasoningEffort: effortForTask('postMortem') },
        );
        const reflection = parseAnswer(raw);
        if (!reflection) return skip('declined-or-malformed');
        return {
            trade: {
                ...trade,
                postMortem: renderPostMortem(reflection, model),
                postMortemCreatedAt: new Date().toISOString(),
                postMortemModel: model,
            },
            wrote: true,
            reason: 'written',
        };
    } catch {
        return skip('failed');
    }
};
