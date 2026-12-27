/** What runs in the background once a dock turn has settled. */

import type { ProviderConfig } from '../../../types/provider';
import { maybeRunAgentLearningPass, maybeRunMemoryDreamIfDue } from '../../learning/learningPassWiring';
import { runTraderLearner } from '../../learning/traderLearner';
import { getActiveUsername } from '../../../utils/activeUser';
import { generateSessionTitle, modelTitleMayReplace } from '../sessionTitle';
import * as chatStore from '../chatStore';
import type { ChatTurnRunnerDeps } from './runnerDeps';

/** Chats already offered to a model for naming: one attempt each. Module-level because the runner is
 *  rebuilt on every composer change. */
const titleAsked = new Set<string>();

/** Ask a model to name this chat, in the background. The first line of the question is already its
 *  title and stays if the call fails. The check runs again when the answer arrives, so a name the
 *  trader typed meanwhile wins. */
export const suggestSessionTitle = (sid: string, provider: ProviderConfig | null): void => {
    if (titleAsked.has(sid)) return;
    const session = chatStore.getSnapshot().sessions.find(s => s.id === sid);
    // A group room's title is the group's name, not this chat's.
    if (!session || session.kind === 'group' || session.groupId) return;
    if (!modelTitleMayReplace(session.titleSource)) return;
    const answerAt = session.entries.findIndex(e => e.role === 'ai' && !e.notice && !e.streaming && e.text.trim());
    if (answerAt < 0) return;
    // The nearest question before the answer, not the first: a retried turn must name the right pair.
    const question = [...session.entries.slice(0, answerAt)]
        .reverse()
        .find(e => e.role === 'user' && e.text.trim() && !e.notice)?.text ?? '';
    const answer = session.entries[answerAt].text;
    if (!question || !answer) return;
    titleAsked.add(sid);
    void generateSessionTitle({ question, answer, fallback: provider })
        .then(title => {
            if (!title) return;
            chatStore.mutate(sid, s => (modelTitleMayReplace(s.titleSource)
                ? { ...s, title, titleSource: 'model' as const }
                : s));
        })
        .catch(() => { /* the message-derived title stays */ });
};

/** Learn from the turn that just settled. Never awaited, and a failure never reaches the turn.
 *
 *  The background review and the Dream need no model, so they run without a provider. The trader
 *  learner uses `learnerCfg`, else the chat's own model, and keeps its own cadence. */
export const maybeReviewSessions = (
    { provider, sessions, symbol }: Pick<ChatTurnRunnerDeps, 'provider' | 'sessions' | 'symbol'>,
    learnerCfg: ProviderConfig | null,
    sid?: string,
): void => {
    // Read the store now: the `sessions` prop predates this turn's answer.
    const freshSessions = chatStore.getSnapshot().sessions;
    const session = (sid ? freshSessions.find(s => s.id === sid) : undefined)
        ?? freshSessions[freshSessions.length - 1];
    // A memory-off chat teaches nothing: no memory, no skill, no lesson.
    if (session && session.memoryOff !== true) {
        const lastUser = [...session.entries].reverse().find(e => e.role === 'user' && e.text.trim());
        const lastAi = [...session.entries].reverse().find(e => e.role === 'ai');
        // Tool lines name the skills this answer opened; the review looks for gaps in them.
        const skillsUsed = lastAi
            ? lastAi.tools
                .map(t => /skill_view\D*([a-z0-9][a-z0-9-]*)/i.exec(t)?.[1] ?? '')
                .filter(s => s.length > 0)
            : [];
        void maybeRunAgentLearningPass({
            sid: session.id,
            userMessage: lastUser?.text ?? '',
            assistantMessage: lastAi?.text ?? '',
            toolCallCount: lastAi?.tools.length ?? 0,
            skillsUsed,
        }).catch(() => { /* a learning pass never breaks a turn */ });
        void maybeRunMemoryDreamIfDue().catch(() => { /* best-effort */ });
    }
    const model = learnerCfg ?? provider;
    if (!model) return;
    const user = getActiveUsername();
    const reviewable = sessions
        .filter(s => s.kind !== 'group' && s.memoryOff !== true && s.entries.some(e => e.role === 'ai' && e.text.trim()))
        .map(s => ({
            id: s.id,
            transcript: s.entries
                .filter(e => e.text.trim())
                .map(e => `${e.role === 'user' ? 'User' : 'Assistant'}: ${e.text}`)
                .join('\n\n'),
            atMs: s.updatedAt,
            symbol,
        }));
    if (reviewable.length > 0) {
        void runTraderLearner(user, model, reviewable.map(s => s.transcript)).catch(() => { /* best-effort */ });
    }
};
