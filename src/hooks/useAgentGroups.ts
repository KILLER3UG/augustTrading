/**
 * Runs a group room of bots.
 * - The first round has the @mentioned members, or everyone. A member that mentions others in its answer calls them for
 * the next round. Without a mention the room is done. ROOM_ROUND_CAP and ROOM_TURN_CAP limit it.
 * - Each turn gets only the messages its member hasn't seen. "(pass)" means it says nothing.
 * - At the end every member that spoke learns once, not once per answer.
 */

import { useCallback, useRef, useState } from 'react';
import { MessageRole } from '../types/enums';
import { Message } from '../types/message';
import { ProviderConfig } from '../types/provider';
import { streamChatAnswer } from '../services/providers/chatAnswer';
import { fetchMarketPrompt } from '../services/analysis/hybridPacket/roomPrompt';
import { AgentBot, findBotById } from '../services/agents/agentRoster';
import { readBotSystemMarkdown, readBotMemoryMarkdown } from '../services/bots/BotMemoryService';
import { settleMessageRow } from '../utils/rowSettlement';
import {
    ROOM_HUMAN_LABEL,
    ROOM_ROUND_CAP,
    ROOM_TURN_CAP,
    buildRoomSystemPrompt,
    couldStillBePass,
    isPassReply,
    parseRoomMentions,
    renderRoomTurn,
    type RoomEntry,
} from '../services/agents/groupRounds';
import { parseDmMarkers } from '../services/agents/botMailbox';
import { lessonFromBotTurn, recordBotTurnInjection, recordBotTurnOutcome } from '../services/agents/botLearning';
import { stripLessonToken } from '../utils/lessonToken';
import { isProviderReady } from '../utils/providerUtils';
import type { LoggedTrade } from '../types';

export interface GroupActivityEntry {
    id: string;
    kind: 'sent' | 'working' | 'replied' | 'passed';
    botName?: string;
    at: number;
    detail?: string;
}

// Ready means `isProviderReady`, so local servers without a key count. The place of use also checks that the provider
// has the bot's model.

interface UseAgentGroupsResult {
    workingBotId: string | null;
    isRunning: boolean;
    activity: GroupActivityEntry[];
    runGroupThread: (group: { id: string; memberIds: string[] }, prompt: string, bots: AgentBot[]) => Promise<void>;
    /** Stops the running round. Unfinished answers are closed. */
    cancelRun: () => void;
}

export const useAgentGroups = ({
    providerConfigs,
    appendMessage,
    patchMessage,
    username,
    /** With live data on, it is loaded once per message and given to every member. */
    hybridEnabled = false,
    loggedTradesRef,
}: {
    providerConfigs: ProviderConfig[];
    appendMessage: (msg: Message) => void;
    patchMessage: (id: string, patch: Partial<Message>) => void;
    /** Active profile — enables per-bot persona/notes in room turns. */
    username?: string | null;
    hybridEnabled?: boolean;
    /** The trade log, so that members also learn from their trades. Without it they learn nothing here. */
    loggedTradesRef?: React.MutableRefObject<LoggedTrade[]>;
}): UseAgentGroupsResult => {
    const [workingBotId, setWorkingBotId] = useState<string | null>(null);
    const [isRunning, setIsRunning] = useState(false);
    const [activity, setActivity] = useState<GroupActivityEntry[]>([]);
    const runNonce = useRef(0);
    const abortRef = useRef<AbortController | null>(null);

    const pushActivity = useCallback((entry: Omit<GroupActivityEntry, 'id' | 'at'>) => {
        // Only the newest entries are kept.
        setActivity(prev => [...prev, { ...entry, id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, at: Date.now() }].slice(-100));
    }, []);
    const pushActivityRef = useRef(pushActivity);
    pushActivityRef.current = pushActivity;

    /**
     * Stops everything: the number of the run changes, so later turns end at once, and the running request is
     * cancelled.
     */
    const cancelRun = useCallback(() => {
        runNonce.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        setWorkingBotId(null);
        setIsRunning(false);
        pushActivityRef.current({ kind: 'passed', botName: 'Room', detail: 'cancelled' });
    }, []);

    const runGroupThread = useCallback(async (group: { id: string; memberIds: string[] }, prompt: string, bots: AgentBot[]): Promise<void> => {
        const trimmed = prompt.trim();
        if (!trimmed || group.memberIds.length === 0) return;
        const nonce = ++runNonce.current;

        const members = group.memberIds
            .map(id => findBotById(bots, id))
            .filter((b): b is AgentBot => Boolean(b));
        if (members.length === 0) return;

        // The mentioned members, or all.
        const mentioned = parseRoomMentions(trimmed, members);
        let speakers: AgentBot[] = mentioned.length > 0 ? mentioned : members;

        // The prompt lands once as the thread opener.
        appendMessage({
            id: `usr-${Date.now()}`,
            role: MessageRole.USER,
            text: trimmed,
            createdAt: new Date().toISOString(),
            roomId: group.id,
        });
        pushActivity({ kind: 'sent' });
        setIsRunning(true);
        const abort = new AbortController();
        abortRef.current = abort;

        // Loaded once for all. Without a coin in the text, or after a failure, it goes on without.
        let hybridInjection = '';
        if (hybridEnabled) {
            try {
                const marketPrompt = await fetchMarketPrompt(trimmed);
                if (runNonce.current !== nonce) return;
                if (marketPrompt) hybridInjection = marketPrompt;
            } catch { /* offline / no symbol — the room runs without live data */ }
        }

        // Everything said so far. Each member remembers how far it has read.
        const room: RoomEntry[] = [{ speaker: ROOM_HUMAN_LABEL, text: trimmed }];
        const lastSeen = new Map<string, number>();
        // One entry per member that spoke, used at the end.
        const recorder = new Map<string, { bot: AgentBot; prompt: string; reply: string; username: string }>();
        let turns = 0;

        try {
            for (let round = 1; round <= ROOM_ROUND_CAP && speakers.length > 0; round++) {
                const nextSpeakers = new Map<string, AgentBot>();
                for (const bot of speakers) {
                    if (runNonce.current !== nonce) return;
                    if (turns >= ROOM_TURN_CAP) {
                        pushActivity({ kind: 'passed', botName: bot.name, detail: 'turn budget' });
                        continue;
                    }
                    const provider = providerConfigs.find(p => p.id === bot.providerId);
                    if (!provider || !isProviderReady(provider) || !provider.models.includes(bot.modelId)) {
                        pushActivity({ kind: 'passed', botName: bot.name, detail: 'provider offline' });
                        continue;
                    }
                    turns++;

                    setWorkingBotId(bot.id);
                    pushActivity({ kind: 'working', botName: bot.name });

                    const unseen = room.slice(lastSeen.get(bot.id) ?? 0);
                    // Before the turn, so that the member sees its own answer next time as "You:".
                    lastSeen.set(bot.id, room.length);
                    const system = buildRoomSystemPrompt(bot, {
                        persona: username ? readBotSystemMarkdown(bot.id) : null,
                        notes: username ? readBotMemoryMarkdown(bot.id) : null,
                        members,
                    }) + (hybridInjection ? `\n\n${hybridInjection}` : '');

                    const config = { ...provider, selectedModel: bot.modelId };
                    const replyId = `grp-${Date.now()}-${bot.id}-${round}`;
                    appendMessage({
                        id: replyId,
                        role: MessageRole.AI,
                        text: '',
                        createdAt: new Date().toISOString(),
                        modelsUsed: { [provider.id]: bot.modelId },
                        isStreaming: true,
                        roomId: group.id,
                    });

                    let visible = '';
                    let lastFlush = 0;
                    const replyStartedAt = Date.now();
                    try {
                        const responseText = await streamChatAnswer(
                            config,
                            renderRoomTurn(bot.name, unseen),
                            [],
                            system,
                            {
                                signal: abort.signal,
                                onText: delta => {
                                    visible += delta;
                                    // A pure "(pass)" must never render — hold
                                    // the bubble empty while it could still be.
                                    if (couldStillBePass(visible)) return;
                                    const now = Date.now();
                                    if (now - lastFlush > 120) {
                                        lastFlush = now;
                                        patchMessage(replyId, { text: visible });
                                    }
                                },
                            },
                        );
                        if (runNonce.current !== nonce) {
                            // A stopped run must still close its row, or it would look unfinished forever.
                            if (abort.signal.aborted) {
                                patchMessage(replyId, settleMessageRow({
                                    text: visible ? `${visible}

(cancelled)` : '',
                                    hidden: !visible,
                                }, 'stopped'));
                            }
                            return;
                        }
                        const rawReply = responseText || visible;
                        // The marks for direct messages and lessons don't belong in the visible text. The lesson is
                        // read from the raw answer.
                        const finalText = stripLessonToken(parseDmMarkers(rawReply).clean.trim());
                        if (isPassReply(finalText)) {
                            // Silence is a first-class outcome: no bubble,
                            // no room entry — just the activity feed.
                            patchMessage(replyId, settleMessageRow({ text: '', hidden: true }, 'completed'));
                            pushActivity({ kind: 'passed', botName: bot.name });
                        } else {
                            patchMessage(replyId, settleMessageRow({ text: finalText, runStats: {
                                runId: replyId,
                                startedAt: new Date(replyStartedAt).toISOString(),
                                finishedAt: new Date().toISOString(),
                                durationMs: Date.now() - replyStartedAt,
                            } }, 'completed'));
                            room.push({ speaker: bot.name, text: finalText });
                            pushActivity({ kind: 'replied', botName: bot.name });
                            if (username) {
                                // The bot's own notes were in this prompt. Noted here, because only shared memory notes
                                // itself.
                                recordBotTurnInjection({ botId: bot.id, username, runId: replyId });
                                // One lesson per member and run. The first answer with a lesson stays; before that, a
                                // newer answer replaces the older one.
                                const prior = recorder.get(bot.id);
                                if (!prior || !lessonFromBotTurn(prior.reply)) {
                                    recorder.set(bot.id, {
                                        bot,
                                        prompt: renderRoomTurn(bot.name, unseen),
                                        reply: rawReply,
                                        username,
                                    });
                                }
                            }
                            // Deterministic routing: mentions in this reply
                            // speak next round (self-excluded; no echo loop).
                            for (const t of parseRoomMentions(finalText, members)) {
                                if (t.id !== bot.id) nextSpeakers.set(t.id, t);
                            }
                        }
                    } catch (error) {
                        // Also after a stop: it must close its own row, even when a newer run has started.
                        if (runNonce.current === nonce || abort.signal.aborted) {
                            const aborted = abort.signal.aborted;
                            // The provider's own reason, in words that can be shown.
                            const rawReason = error instanceof Error ? error.message.trim() : '';
                            const reason = rawReason
                                ? /[.!?]$/.test(rawReason) ? rawReason.slice(0, 160) : `${rawReason.slice(0, 160)}.`
                                : 'provider error';
                            patchMessage(replyId, settleMessageRow({
                                text: aborted
                                    ? (visible ? `${visible}\n\n(cancelled)` : '')
                                    : (visible
                                        ? `${visible}\n\n(failed: ${reason})`
                                        : `(${bot.name} could not reply — ${reason})`),
                                hidden: aborted && !visible,
                            }, aborted ? 'stopped' : 'failed', { error: aborted ? undefined : reason, hasText: !!visible }));
                            if (!aborted) pushActivity({ kind: 'passed', botName: bot.name, detail: reason });
                        }
                    }
                }
                // A round where nobody was addressed = the room settled.
                speakers = [...nextSpeakers.values()];
            }
        } finally {
            if (abortRef.current === abort) abortRef.current = null;
            // The end of the room, also after a stop or at the limit: each member that spoke learns once.
            for (const { bot, prompt, reply, username } of recorder.values()) {
                void recordBotTurnOutcome(bot, prompt, reply, {
                    username,
                    trades: loggedTradesRef?.current ?? [],
                });
            }
            if (runNonce.current === nonce) {
                setWorkingBotId(null);
                setIsRunning(false);
            }
        }
    }, [providerConfigs, appendMessage, patchMessage, pushActivity, username, hybridEnabled, loggedTradesRef]);

    return { workingBotId, isRunning, activity, runGroupThread, cancelRun };
};

export default useAgentGroups;
