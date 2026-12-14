/**
 * useDockConversationSync — keeps the Chart AI dock and App's conversation
 * store naming ONE thread. Extracted from App.tsx (plan O-105).
 *
 * The dock is a VIEW of `messages`: it shows the canonical rows of the
 * conversation its active session is bound to, and its turns are committed
 * back into that conversation here. Four pieces move together because they
 * share one invariant — App's active conversation and the dock's active
 * session name the same conversation:
 *  - following a dock-side binding change into App (review finding F8);
 *  - the bound bot's thread, selected from `messages` once;
 *  - committing dock bot turns and mirrored solo turns into the conversation;
 *  - adopting (or minting) the conversation a dock solo turn speaks into.
 *
 * `bindDockConversation` is the one way App's own openers (rail open, New
 * chat) bind the dock, so the follow effect does not bounce them back.
 *
 * Moved verbatim: callbacks, effect, dependency lists and comments are the
 * ones App owned.
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { MessageRole, type Conversation, type Message } from '../types';
import type { ReasoningEffort } from '../types/provider';
import type { AgentBot } from '../services/agents/agentRoster';
import type { SoloTurnRow } from '../services/trade/chatTurnMirror';
import * as chatStore from '../services/trade/chatStore';
import { threadForProvider } from '../utils/agentThreads';
import { createNewConversation, findReusableThrowawayConversation } from '../utils/conversationUtils';

export interface UseDockConversationSyncArgs {
    conversationHistory: Conversation[];
    setConversationHistory: Dispatch<SetStateAction<Conversation[]>>;
    activeConversationId: string | null;
    setActiveConversationId: (id: string | null) => void;
    activeConversation: Conversation | undefined;
    messages: Message[];
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;
    handleLoadConversation: (id: string) => void;
    bots: AgentBot[];
}

export interface UseDockConversationSyncResult {
    /** The canonical rows of the bot the dock is bound to. */
    tradeBotThread: Message[];
    commitDockBotTurn: (bot: AgentBot, prompt: string, answer?: string, workedMs?: number, effort?: ReasoningEffort, cards?: SoloTurnRow['cards']) => void;
    commitSoloChatTurn: (row: SoloTurnRow, conversationId: string) => void;
    ensureDockTurnConversation: (conversationId?: string) => string | null;
    /** Bind the dock to `conversationId` as App's own choice: recorded as
     *  already followed, then bound in the store. */
    bindDockConversation: (conversationId: string, opts?: chatStore.BindConversationOpts) => void;
}

export const useDockConversationSync = ({
    conversationHistory, setConversationHistory, activeConversationId, setActiveConversationId,
    activeConversation, messages, updateMessages, handleLoadConversation, bots,
}: UseDockConversationSyncArgs): UseDockConversationSyncResult => {
    /** The dock's OWN binding, read from the module store. The canonical rows
     *  projected into a dock session must be chosen by the session the dock is
     *  actually SHOWING — not by the last roster click (`tradeBotRequest`,
     *  which a dock-menu open never updates) and not by App's active
     *  conversation (which a rail open used to change without binding the
     *  dock, stitching two threads into one transcript). `chatStore` is the
     *  single source of the binding; `tradeBotRequest` stays only as the
     *  roster's open request, consumed by the dock's own effect. */
    const dockSnapshot = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const dockActiveSession = useMemo(
        () => dockSnapshot.sessions.find(s => s.id === dockSnapshot.activeId),
        [dockSnapshot],
    );
    // Follow the dock's binding (review finding F8): a dock-side session
    // switch (history menu, roster) changes the store's active session only,
    // and the dock merges App's ACTIVE conversation rows into any session
    // with a conversationId — so a switch to a session bound to a DIFFERENT
    // conversation used to render that conversation's entries stitched under
    // the previous conversation's canonical rows until the next dock send
    // flipped App. App now follows: when the dock's bound conversation
    // changes, it becomes App's active conversation too, and `messages`
    // (what conversationRows feeds the merge) names the same conversation the
    // dock shows. A chart-side session has no binding — App stays where it
    // is, and the merge is skipped for it by construction.
    const lastFollowedConversationRef = useRef<string | null>(null);
    useEffect(() => {
        const bound = dockActiveSession?.conversationId ?? null;
        if (!bound || conversationHistory.length === 0) return;
        if (!conversationHistory.some(c => c.id === bound)) {
            // An orphaned/pre-seed dock binding must yield to App's loaded
            // active conversation so reloaded/seeded threads render intact.
            if (activeConversationId && conversationHistory.some(c => c.id === activeConversationId)) {
                lastFollowedConversationRef.current = activeConversationId;
                chatStore.bindConversation(activeConversationId);
            }
            return;
        }
        if (bound === lastFollowedConversationRef.current) return;
        lastFollowedConversationRef.current = bound;
        if (bound !== activeConversationId) handleLoadConversation(bound);
    }, [dockActiveSession?.conversationId, activeConversationId, conversationHistory, handleLoadConversation]);

    /** The canonical conversation for the bot the dock is bound to, as rows,
     *  recomputed whenever `messages` changes.
     *
     *  This is what makes a bot session in the dock a VIEW of the conversation
     *  rather than a copy taken when it was opened: a turn said in the Chat
     *  surface appears in an already-open dock session with nothing to click.
     *
     *  There is deliberately no second copy of this selection anywhere: a
     *  filter here that disagreed with the Chat rail's would be a filter that
     *  decides who owns a message, twice. */
    const tradeBotThread = useMemo(() => {
        const botId = dockActiveSession?.botId;
        if (!botId) return [];
        const b = bots.find(x => x.id === botId);
        if (!b) return [];
        return threadForProvider(messages, b.providerId, b.modelId, b.id);
    }, [dockActiveSession, bots, messages]);

    /** A bot turn asked in the Chart AI dock, committed to the conversation
     *  that owns it.
     *
     *  The dock is a VIEW of `messages` (see `entriesForSession` in
     *  `services/trade/chatSessions.ts`), and a view cannot write. So the turn
     *  had to be committed here, and until
     *  it was, a question asked in Chart AI produced an answer the Chat
     *  surface could not see — the trader switched surfaces and found the
     *  exchange had never happened.
     *
     *  Both rows go in, because the dock's composer writes into the chat
     *  session, not the conversation: unlike the Agents surface, the trader's own
     *  line is NOT already there waiting to be claimed. The answer is stamped
     *  `botId` + `modelsUsed`, which is what lets `threadForProvider` claim the
     *  pair as this bot's thread, and what keeps it out of the desk pane —
     *  one stamp, both behaviours, and no second opinion about ownership.
     *
     *  `answer === undefined` is the trader's question; a string is the settled
     *  answer. Two calls rather than one, so the question is visible in the
     *  other surface while it is still being answered.
     */
    const commitDockBotTurn = useCallback((bot: AgentBot, prompt: string, answer?: string, workedMs?: number, effort?: ReasoningEffort, cards?: SoloTurnRow['cards']): void => {
        const at = new Date().toISOString();
        const row: Message = answer === undefined
            ? { id: `dbu-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role: MessageRole.USER, text: prompt, createdAt: at }
            : {
                id: `dba-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                role: MessageRole.AI,
                text: answer,
                createdAt: at,
                modelsUsed: { [bot.providerId]: bot.modelId },
                botId: bot.id,
                // The work time the dock's own block measured, committed onto the
                // message so the Agents surface's collapsed block shows the same
                // "Analyzed for Ns" this dock row did — and so it survives a
                // reload. Without it the Chat rail's runStats is the only source
                // and a dock-native answer shows no duration there. The window
                // has to agree with itself: startedAt is derived from the
                // measured duration, not stamped at the commit instant, or the
                // row reports a run that began after it finished.
                ...(typeof workedMs === 'number' ? { runStats: { runId: `dock-${bot.id}-${Date.now()}`, startedAt: new Date(Date.parse(at) - workedMs).toISOString(), finishedAt: at, durationMs: workedMs, ...(effort ? { effort } : {}) } } : {}),
                // F10: the cards mirror onto the canonical Message.
                ...(cards ?? {}),
            };
        updateMessages(prev => [...prev, row], activeConversationId ?? null);
    }, [updateMessages, activeConversationId]);

    /** A solo (desk) turn asked in the Chart AI panel, committed into the
     *  conversation that owns it — under the entry's OWN id.
     *
     *  `commitDockBotTurn` mints fresh ids because a bot's question has no local
     *  row to match. A solo turn does: the panel is already painting this exact
     *  bubble, and `entriesForSession` merges by id. Reusing the id is what makes
     *  one turn ONE row in both homes — a new id here would append a second
     *  answer to the pane that just wrote it.
     *
     *  Deliberately un-stamped: no `botId`, no `modelsUsed`. A desk answer is the
     *  desk's, and `deskThread` drops only rows a bot positively owns. */
    const commitSoloChatTurn = useCallback((
        row: SoloTurnRow,
        conversationId: string,
    ): void => {
        // The row's stamp is the TURN's send time when the mirror carried it,
        // not the commit moment: the mirror starts after the context fetch, so
        // a commit-time stamp started the Agents surface's clock up to ~2.4s
        // late — one round-boundary from reading younger than the dock's.
        const at = typeof row.at === 'number' && Number.isFinite(row.at)
            ? new Date(row.at).toISOString()
            : new Date().toISOString();
        // What a mirrored desk turn OWNS on the row. The trace rides under the
        // answering provider's key — the same key the Agents surface's own live
        // writer uses — so one turn is one paragraph, not two.
        const live = (createdAt: string): Partial<Message> => ({
            isStreaming: !!row.streaming,
            ...(row.reasoning ? { thoughtProcesses: { [row.speakerKey ?? 'desk']: row.reasoning } } : {}),
            ...(row.tools ? { toolEvents: row.tools } : {}),
            ...(row.toolIds ? { toolIds: row.toolIds } : {}),
            ...(row.error ? { error: row.error } : {}),
            ...(typeof row.workedMs === 'number'
                ? { runStats: { runId: `desk-${row.id}`, startedAt: createdAt, finishedAt: createdAt, durationMs: row.workedMs, ...(row.effort ? { effort: row.effort } : {}) } }
                : {}),
            // F10: the decision cards mirror onto the canonical row, so a
            // reload hydrates the pending card (see cardHydration) instead of
            // losing it.
            ...(row.cards ? { ...row.cards } : {}),
        });
        updateMessages(prev => {
            const idx = prev.findIndex(m => m.id === row.id);
            if (idx < 0) {
                return [...prev, {
                    id: row.id,
                    role: row.role === 'user' ? MessageRole.USER : MessageRole.AI,
                    text: row.text,
                    createdAt: at,
                    ...(row.role === 'ai' ? live(at) : {}),
                }];
            }
            // UPSERT, never replace. The dock's mirror writes this row every
            // ~200ms while the turn runs, and a field another writer owns —
            // the analysis, the planId receipt, an attached image — must
            // survive the next patch. Only the mirrored fields move.
            return prev.map((m, i) => (i === idx
                ? { ...m, text: row.text, ...(row.role === 'ai' ? live(m.createdAt ?? at) : {}) }
                : m));
        }, conversationId);
    }, [updateMessages]);

    /** Adopt (or mint) the conversation a Chart AI solo turn speaks into, and
     *  point the Agents surface at it.
     *
     *  A dock session started on the Trade screen had no conversation at all, so
     *  nothing said there could ever appear in the Agents surface — the two homes
     *  were two transcripts wearing one app. Every solo turn now resolves to a
     *  thread first: the session's own binding if it still exists, else the
     *  unused blank conversation the housekeeping reuses for "New chat", else a
     *  fresh one. Making it ACTIVE is the other half of the sync: the thread you
     *  are typing in is the thread the other home shows. */
    const ensureDockTurnConversation = useCallback((conversationId?: string): string | null => {
        if (conversationId && conversationHistory.some(c => c.id === conversationId)) {
            if (conversationId !== activeConversationId) setActiveConversationId(conversationId);
            return conversationId;
        }
        // The SEND path's reuse (owner 1.3.2): a thread whose turn never
        // landed — blank, or a prompt and its error — is the same turn again,
        // not a new thread. Reusing it here is what stops the starter-chip /
        // failed-turn spam from minting a twin sidebar row per click.
        // Ctrl+N keeps the blank-only rule (handleNewConversation).
        const reusable = findReusableThrowawayConversation(conversationHistory, activeConversationId);
        if (reusable && !chatStore.isConversationRunning(reusable.id)) {
            if (reusable.id !== activeConversationId) {
                setConversationHistory(prev => [
                    { ...reusable, timestamp: Date.now() },
                    ...prev.filter(c => c.id !== reusable.id),
                ]);
                setActiveConversationId(reusable.id);
            }
            return reusable.id;
        }
        const newConv = createNewConversation();
        if (activeConversation) {
            newConv.ocrModel = activeConversation.ocrModel;
            newConv.leverage = activeConversation.leverage;
        }
        setConversationHistory(prev => [newConv, ...prev]);
        setActiveConversationId(newConv.id);
        return newConv.id;
    }, [conversationHistory, activeConversationId, setActiveConversationId, activeConversation, setConversationHistory]);

    const bindDockConversation = useCallback((conversationId: string, opts?: chatStore.BindConversationOpts): void => {
        lastFollowedConversationRef.current = conversationId;
        chatStore.bindConversation(conversationId, opts);
    }, []);

    return { tradeBotThread, commitDockBotTurn, commitSoloChatTurn, ensureDockTurnConversation, bindDockConversation };
};
