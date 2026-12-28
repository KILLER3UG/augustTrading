/** One model, or one bot, answers a message. The answer is also written into the conversation the Agents page shows. */

import type { ProviderConfig } from '../../../types/provider';
import { getActiveUsername } from '../../../utils/activeUser';
import { settleDockEntry } from '../../../utils/rowSettlement';
import { sanitizeErrorText } from '../../../utils/runStatus';
import type { Attachment } from '../../../hooks/useChatAttachments';
import type { AgentBot } from '../../agents/agentRoster';
import { recordBotTurnOutcome } from '../../agents/botLearning';
import type { ChatMessage } from '../../providers/GenericProviderService';
import { DEFAULT_MAX_HISTORY_IMAGES, pruneHistoryImages } from '../../providers/shortenChat/historyImages';
import type { LiveEntry, LiveSession } from '../chatStore';
import { type SoloTurnRow, startEntryMirror } from '../chatTurnMirror';
import { prepareStableSystemPrompt } from '../systemPrefixCore';
import { userContentWithImage } from '../userContentWithImage';
import { maybeReviewSessions, suggestSessionTitle } from './afterTurn';
import { botOf, changeRow, findRow, ownModelOf } from './chatRows';
import type { ComposerInput } from './composerInput';
import { workedMsFor } from './entryClock';
import type { ChatTurnRunnerDeps } from './runnerDeps';
import { runSeatTurn, turnEffortFor } from './seatTurn';

/** How many earlier messages go along with a question. */
export const HISTORY_ROWS = 10;

interface SoloTurnInput {
    chat: LiveSession;
    /** The conversation that gets a copy. A bot has its own instead. */
    conversationId: string | undefined;
    question: LiveEntry;
    answer: LiveEntry;
    input: ComposerInput;
    picture?: Attachment;
    history: LiveEntry[];
    /** The question with the chart, the evidence and the files around it. */
    prompt: string;
    provider: ProviderConfig;
    run: AbortController;
    requireTools: boolean;
    fullAnalysis: boolean;
}

/** The start of the prompt stays the same between turns, so that providers can reuse it. Changes come as a message of their own. */
const systemMessages = (sid: string, prompt: string, history: LiveEntry[]): { system: ChatMessage; update: ChatMessage[] } => {
    const changingPart = prompt.indexOf('\n\n**SKILLS');
    const [fixed, changing] = changingPart > 0
        ? [prompt.slice(0, changingPart), [{ key: 'dynamic_context', content: prompt.slice(changingPart + 2) }]]
        : [prompt, []];
    const historyChars = history.reduce((sum, entry) => sum + entry.text.length, 0);
    const { system, delta } = prepareStableSystemPrompt(sid, fixed, changing, historyChars);
    return {
        system: { role: 'system', content: system },
        update: delta ? [{ role: 'user', content: delta }] : [],
    };
};

/** Earlier screenshots go along as pictures, so that a question about "that pattern" can still see it. */
const historyMessage = (entry: LiveEntry, model: string): ChatMessage[] => {
    if (!entry.text.trim() && !entry.image) return [];
    if (entry.role !== 'user') return [{ role: 'assistant', content: entry.text }];
    const picture = entry.image ? { kind: 'image', payload: entry.image } : undefined;
    return [{ role: 'user', content: userContentWithImage(entry.text, picture, model) }];
};

const buildMessages = (deps: ChatTurnRunnerDeps, turn: SoloTurnInput, bot: AgentBot | undefined, model: string): ChatMessage[] => {
    const recent = turn.history.slice(-HISTORY_ROWS);
    const { system, update } = systemMessages(turn.chat.id, deps.systemPromptFor(bot), recent);
    return pruneHistoryImages([
        system,
        ...recent.flatMap(entry => historyMessage(entry, model)),
        ...update,
        { role: 'user', content: userContentWithImage(turn.prompt, turn.picture, model) },
    ], DEFAULT_MAX_HISTORY_IMAGES).messages;
};

const CARDS = [
    'proposal', 'settlementCorrection', 'tradeAction', 'riskChange', 'aiSettingChange',
    'strategyActivation', 'sessionPlan', 'ruleProposal', 'statsCard',
] as const satisfies readonly (keyof LiveEntry & keyof NonNullable<SoloTurnRow['cards']>)[];

/** The decision cards of an answer, so that they are still there after a restart. */
const cardsOf = (entry: LiveEntry): Pick<SoloTurnRow, 'cards'> => {
    const cards = Object.fromEntries(CARDS.filter(card => entry[card]).map(card => [card, entry[card]]));
    return Object.keys(cards).length > 0 ? { cards } : {};
};

/** The caller frees the chat afterwards. */
export const runSoloTurn = async (deps: ChatTurnRunnerDeps, turn: SoloTurnInput): Promise<void> => {
    const { chat, conversationId, question, answer, input, provider, run, requireTools, fullAnalysis } = turn;
    const sid = chat.id;
    const bot = botOf(deps, chat);
    const config = (bot && ownModelOf(deps, chat)) || provider;
    changeRow(sid, answer.id, entry => ({ ...entry, speaker: bot?.name ?? `${config.id}:${config.selectedModel}` }));
    const messages = buildMessages(deps, turn, bot, config.selectedModel);

    // Now, and not at the end, so that the Agents page shows the question while it is answered.
    if (bot) deps.onBotTurnCommit?.(bot, { id: question.id, role: 'user', text: input.text });
    else if (conversationId) {
        deps.onSoloTurnCommit?.({ id: question.id, role: 'user', text: input.text, at: question.at }, conversationId);
    }
    // Copies the answer into the conversation while it arrives, under the same id.
    const mirror = !bot && conversationId && deps.onSoloTurnCommit
        ? startEntryMirror({
            sid, entryId: answer.id, conversationId, speakerKey: config.id, commit: deps.onSoloTurnCommit,
        })
        : null;
    try {
        await runSeatTurn(deps, {
            sid, entryId: answer.id, config, messages, mailboxSeat: '', rawTraderQuestion: input.question,
            requireTools, fullAnalysis, initialViewedSkills: input.skill?.viewed,
        });
    } catch (error) {
        // After Stop, the answer keeps what had arrived.
        if (!run.signal.aborted) {
            // The error has its own field, also when some text arrived: half a plan without a stop must not look finished.
            // Keys are removed from it, because this row is saved and backed up.
            const reason = sanitizeErrorText(error);
            changeRow(sid, answer.id, entry => settleDockEntry(
                { ...entry, workedMs: workedMsFor(answer.at) },
                'failed',
                { error: reason, hasText: Boolean(entry.text?.trim()) },
            ));
        }
    } finally {
        changeRow(sid, answer.id, entry => settleDockEntry(
            { ...entry, workedMs: entry.workedMs ?? workedMsFor(answer.at) },
            'completed',
        ));
        maybeReviewSessions(deps, ownModelOf(deps, chat), sid);

        const settled = findRow(sid, answer.id);
        if (settled?.text.trim()) {
            const row: SoloTurnRow = {
                id: answer.id, role: 'ai', text: settled.text, workedMs: workedMsFor(answer.at), effort: turnEffortFor(deps),
            };
            if (bot) deps.onBotTurnCommit?.(bot, { ...row, ...cardsOf(settled) });
            // `streaming: false` ends the row when no copy was running.
            else if (conversationId) deps.onSoloTurnCommit?.({ ...row, streaming: false }, conversationId);
        }
        // Writes the last state too, so that no row is left as still arriving.
        mirror?.stop();
        suggestSessionTitle(sid, deps.provider);
        const username = getActiveUsername();
        if (bot && username && settled?.text.trim()) {
            void recordBotTurnOutcome(bot, input.text, settled.text, { username, trades: deps.trades });
        }
    }
};
