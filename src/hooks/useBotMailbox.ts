/**
 * Direct messages between bots. Delivers a message, lets the bot answer, and passes on what its answer addresses to
 * others, or tells the sender that there is a reply. One message at a time per bot, with a limit on age, number and
 * hops. The rules are in services/agents/botMailbox.ts.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import type { AgentBot } from '../services/agents/agentRoster';
import { findProviderById, isProviderReady } from '../utils/providerUtils';
import { settleMessageRow } from '../utils/rowSettlement';
import type { ProviderConfig } from '../types/provider';
import type { Message } from '../types';
import { MessageRole } from '../types/enums';
import { streamQuickResponse } from '../services/providers/GenericAnalysisService';
import { fetchMarketPrompt } from '../services/analysis/hybridPacket/roomPrompt';
import {
    readBotSystemMarkdown,
    readBotMemoryMarkdown,
} from '../services/bots/BotMemoryService';
import { threadForProvider } from '../utils/agentThreads';
import {
    buildBotSharedMemoryContext,
    recordBotTurnInjection,
    recordBotTurnOutcome,
} from '../services/agents/botLearning';
import type { LoggedTrade } from '../types';
import {
    DM_ENVELOPE_TTL_MS,
    DM_MAX_FANOUT,
    DM_RATE_LIMIT,
    DM_RATE_WINDOW_MS,
    buildBotSystemPrompt,
    dmEnvelopeText,
    dmMessageRow,
    dmNoticeRow,
    dmReplyNoticeText,
    parseDmMarkers,
    refuseText,
    validateDM,
    type DMEnvelope,
} from '../services/agents/botMailbox';

interface UseBotMailboxArgs {
    bots: AgentBot[];
    providerConfigs: ProviderConfig[];
    username: string | null;
    messagesRef: React.MutableRefObject<Message[]>;
    appendMessage: (msg: Message) => void;
    patchMessage: (id: string, patch: Partial<Message>) => void;
    /** With live data on, the bot gets the prices of the coin in the message. */
    hybridEnabled?: boolean;
    /** The trade log, so that the bot also learns from its closed trades. Without it, it only writes its own notes. */
    loggedTradesRef?: React.MutableRefObject<LoggedTrade[]>;
}

export interface UseBotMailboxResult {
    /** DMs completed since boot — bump the roster rail's Coach-style badge. */
    dmActivityCount: number;
    /** True while any queue is draining (rail "working" affordance). */
    dmBusy: boolean;
    /** Bot ids whose queue is draining right now (rail working-pulse). */
    dmBusyBotIds: string[];
    /** Deliver an envelope into the target's queue and drain it. */
    deliverDM: (envelope: DMEnvelope, fromBot: AgentBot) => void;
    /**
     * Looks for messages to other bots in a finished answer, removes them from the text and delivers them. Refusals
     * become a note. Returns whether there were any.
     */
    dispatchFromBotReply: (bot: AgentBot, messageId: string, rawText: string, hop: number) => boolean;
    /** The trader writes to a bot. Returns false when its provider isn't ready. */
    runUserBotTurn: (bot: AgentBot, prompt: string) => Promise<boolean>;
    /** Stops the bot's running answer. Messages waiting behind it still come. Returns whether something was stopped. */
    cancelDmTurn: (botId: string) => boolean;
}

/** The provider is ready (also local ones without a key) and has the bot's model. */
const isProviderReadyFor = (configs: ProviderConfig[], providerId: string, modelId: string): boolean => {
    const p = findProviderById(configs, providerId);
    return !!p && isProviderReady(p) && p.models.includes(modelId);
};

export const useBotMailbox = ({
    bots, providerConfigs, username, messagesRef, appendMessage, patchMessage,
    hybridEnabled = false, loggedTradesRef,
}: UseBotMailboxArgs): UseBotMailboxResult => {
    // Per-target serial queues (a per-profile lock, in-memory).
    const queues = useRef<Map<string, DMEnvelope[]>>(new Map());
    const busy = useRef<Set<string>>(new Set());
    // Bots answering the trader. Not the same as `busy`, which holds back the queue: a message arriving now must wait
    // and not be lost.
    const userTurns = useRef<Set<string>>(new Set());
    const rate = useRef<number[]>([]);
    const processed = useRef<Set<string>>(new Set());
    const [dmActivityCount, setDmActivityCount] = useState(0);
    const [dmBusy, setDmBusy] = useState(false);
    // Which bots are streaming a reply right now (rail working-pulse).
    const [busyIds, setBusyIds] = useState<string[]>([]);
    // Running requests per bot. There can be two, one for the trader and one from the queue, and Stop must reach both.
    const controllers = useRef<Map<string, Set<AbortController>>>(new Map());
    const syncBusy = useCallback(() => {
        const ids = [...new Set([...busy.current, ...userTurns.current])];
        setBusyIds(ids);
        setDmBusy(ids.length > 0);
    }, []);

    const botsRef = useRef(bots);
    botsRef.current = bots;
    const configsRef = useRef(providerConfigs);
    configsRef.current = providerConfigs;

    const botById = useCallback((id: string): AgentBot | null =>
        botsRef.current.find(b => b.id === id) ?? null, []);

    const notice = useCallback((bot: AgentBot, text: string): void => {
        appendMessage(dmNoticeRow(text, bot.providerId, bot.modelId, `dmn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, bot.id));
    }, [appendMessage]);

    const runBotTurn = useCallback(async (bot: AgentBot, prompt: string, opts: {
        /** The DM that triggered this turn (undefined = user-initiated). */
        triggeredBy?: { envelope: DMEnvelope; from: AgentBot };
    }): Promise<void> => {
        const configs = configsRef.current;
        // Also without a key for local servers.
        const provider = configs.find(c => c.id === bot.providerId && isProviderReady(c) && c.models.includes(bot.modelId));
        if (!provider) {
            if (opts.triggeredBy) notice(opts.triggeredBy.from, refuseText('no_provider', bot.name));
            return;
        }
        const persona = username ? readBotSystemMarkdown(bot.id) : null;
        const notes = username ? readBotMemoryMarkdown(bot.id) : null;
        // Live data for the coin in the message. If it can't be loaded, the bot answers without.
        const controller = new AbortController();
        let live = controllers.current.get(bot.id);
        if (!live) { live = new Set(); controllers.current.set(bot.id, live); }
        live.add(controller);
        const replyId = `dmr-${Date.now()}-${bot.id}`;
        try {
            // Before loading the data, so that Stop already works then. The loading itself can't be cancelled; it is
            // checked below.
            let hybridInjection = '';
            if (hybridEnabled) {
                try {
                    const marketPrompt = await fetchMarketPrompt(prompt);
                    if (marketPrompt) hybridInjection = marketPrompt;
                } catch { /* offline / no symbol — the turn runs without live data */ }
            }
            // The bot also reads the shared memory, if its scope allows. Noted under this turn's id, so that a later
            // trade knows what the bot had seen.
            const memoryScope = bot.memoryScope ?? 'global';
            let sharedMemory = '';
            if (username) {
                sharedMemory = buildBotSharedMemoryContext(prompt, { botId: bot.id, memoryScope, runId: replyId });
                recordBotTurnInjection({ botId: bot.id, username, runId: replyId });
            }
            const system = buildBotSystemPrompt(bot, { persona, notes, teammates: botsRef.current })
                + (sharedMemory ? `\n\nSHARED NOTEBOOK (weigh it like your own notes):\n${sharedMemory}` : '')
                + (hybridInjection ? `\n\n${hybridInjection}` : '');
            const history = threadForProvider(messagesRef.current, bot.providerId, bot.modelId, bot.id);
            // The incoming message must be visible in the bot's thread, even if the answer is stopped.
            if (opts.triggeredBy) {
                appendMessage(dmMessageRow(
                    dmEnvelopeText(opts.triggeredBy.from.name, opts.triggeredBy.envelope),
                    `dmr-in-${opts.triggeredBy.envelope.id}`,
                    {
                        fromName: opts.triggeredBy.from.name,
                        task: opts.triggeredBy.envelope.text,
                        constraints: opts.triggeredBy.envelope.constraints,
                        expecting: opts.triggeredBy.envelope.expecting,
                    },
                ));
            }
            if (controller.signal.aborted) {
                // Stopped while loading: no answer was started, so only this note is written.
                appendMessage({
                    id: replyId, role: MessageRole.AI,
                    text: `(${bot.name}'s reply was stopped.)`,
                    createdAt: new Date().toISOString(),
                    modelsUsed: { [bot.providerId]: bot.modelId },
                    botId: bot.id, isStreaming: false,
                });
                return;
            }
            appendMessage({
                id: replyId,
                role: MessageRole.AI,
                text: '',
                createdAt: new Date().toISOString(),
                modelsUsed: { [bot.providerId]: bot.modelId },
                // Two bots can use the same model; only the id tells them apart.
                botId: bot.id,
                isStreaming: true,
            });
        const replyStartedAt = Date.now();
            const raw = await streamQuickResponse(
                { ...provider, selectedModel: bot.modelId },
                prompt,
                history,
                system,
                controller.signal,
            );
            // The full answer; messages to other bots are removed afterwards. `runId` is the id under which the bot's
            // memory was noted, so a trade from this answer can be traced back.
            patchMessage(replyId, settleMessageRow({
                text: raw,
                runStats: {
                    runId: replyId,
                    startedAt: new Date(replyStartedAt).toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: Date.now() - replyStartedAt,
                },
            }, 'completed'));
            // Chain depth: a DM-triggered turn's own DMs are one hop deeper
            // than the envelope that woke it.
            const nextHop = opts.triggeredBy ? opts.triggeredBy.envelope.hop + 1 : 0;
            dispatchRef.current(bot, replyId, raw, nextHop);
            // The bot learns from the turn: a note in its memory, and its closed trades. This doesn't hold up anything.
            if (username) {
                void recordBotTurnOutcome(bot, prompt, raw, {
                    username,
                    trades: loggedTradesRef?.current ?? [],
                });
            }
            if (opts.triggeredBy) {
                // The sender gets a note that there is a reply. It doesn't answer by itself, or two bots could go on
                // forever.
                appendMessage(dmNoticeRow(
                    dmReplyNoticeText(bot.name, raw.trim()),
                    opts.triggeredBy.from.providerId, opts.triggeredBy.from.modelId,
                    `dmw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    // The sender's own id, or another bot with the same model could show this note.
                    opts.triggeredBy.from.id,
                ));
                setDmActivityCount(n => n + 1);
            }
        } catch (error) {
            if (controller.signal.aborted) {
                // A deliberate Stop, not a failure: the provider never erred
                // and the turn must not read as one.
                patchMessage(replyId, settleMessageRow({
                    text: `(${bot.name}'s reply was stopped.)`,
                }, 'stopped'));
            } else {
                // The provider's own reason, in words that can be shown.
                const rawReason = error instanceof Error ? error.message.trim() : '';
                const reason = rawReason
                    ? /[.!?]$/.test(rawReason) ? rawReason.slice(0, 160) : `${rawReason.slice(0, 160)}.`
                    : 'provider error';
                patchMessage(replyId, settleMessageRow({
                    text: `(${bot.name} could not process the DM — ${reason})`,
                }, 'failed', { error: reason, hasText: true }));
            }
        } finally {
            live?.delete(controller);
            if (live && live.size === 0) controllers.current.delete(bot.id);
        }
    }, [appendMessage, patchMessage, messagesRef, notice, username, hybridEnabled, loggedTradesRef]);

    const drain = useCallback(async (botId: string): Promise<void> => {
        if (busy.current.has(botId)) return; // serial per target
        const q = queues.current.get(botId);
        if (!q || q.length === 0) return;
        busy.current.add(botId);
        syncBusy();
        try {
            while (q.length > 0) {
                const env = q.shift()!;
                const target = botById(env.toBotId);
                const from = botById(env.fromBotId);
                if (!target) continue;
                if (Date.now() - env.queuedAt > DM_ENVELOPE_TTL_MS) {
                    if (from) notice(from, refuseText('expired', target.name));
                    continue;
                }
                rate.current = rate.current.filter(t => Date.now() - t < DM_RATE_WINDOW_MS);
                if (rate.current.length >= DM_RATE_LIMIT) {
                    if (from) notice(from, refuseText('rate_limited', target.name));
                    continue;
                }
                rate.current.push(Date.now());
                await runBotTurn(target, dmEnvelopeText(from?.name ?? 'a teammate', env), {
                    triggeredBy: from ? { envelope: env, from } : undefined,
                });
            }
        } finally {
            busy.current.delete(botId);
            syncBusy();
        }
    }, [botById, notice, runBotTurn, syncBusy]);

    const deliverDM = useCallback((env: DMEnvelope, fromBot: AgentBot): void => {
        const q = queues.current.get(env.toBotId) ?? [];
        q.push(env);
        queues.current.set(env.toBotId, q);
        void drain(env.toBotId);
        void fromBot; // attribution already rides the envelope text
    }, [drain]);

    const runUserBotTurn = useCallback(async (bot: AgentBot, prompt: string): Promise<boolean> => {
        if (!isProviderReadyFor(configsRef.current, bot.providerId, bot.modelId)) return false;
        userTurns.current.add(bot.id);
        syncBusy();
        try {
            await runBotTurn(bot, prompt, {});
        } finally {
            userTurns.current.delete(bot.id);
            syncBusy();
        }
        return true;
    }, [runBotTurn, syncBusy]);

    const cancelDmTurn = useCallback((botId: string): boolean => {
        const live = controllers.current.get(botId);
        if (!live || live.size === 0) return false;
        for (const c of live) c.abort();
        return true;
    }, []);

    // Both functions need each other, so one goes through a ref.
    const dispatchRef = useRef<(bot: AgentBot, messageId: string, rawText: string, hop: number) => boolean>(
        () => false,
    );

    const dispatchFromBotReply = useCallback((bot: AgentBot, messageId: string, rawText: string, hop: number): boolean => {
        if (processed.current.has(messageId)) return false;
        const { clean, marks } = parseDmMarkers(rawText);
        if (marks.length === 0) return false;
        processed.current.add(messageId);
        patchMessage(messageId, { text: clean });
        // At most DM_MAX_FANOUT messages per answer. More are refused with a note. The same message twice is sent once.
        let delivered = 0;
        const seen = new Set<string>();
        for (const mark of marks) {
            const key = `${mark.handle.toLowerCase()}\u0000${mark.text}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const v = validateDM(botsRef.current, bot, mark.handle, mark.text, hop,
                (pid, mid) => isProviderReadyFor(configsRef.current, pid, mid),
                { constraints: mark.constraints, expecting: mark.expecting });
            if (v.ok) {
                if (delivered >= DM_MAX_FANOUT) {
                    notice(bot, refuseText('fanout_cap', mark.handle));
                    continue;
                }
                delivered += 1;
                deliverDM(v.envelope, bot);
            } else {
                notice(bot, refuseText(v.reason, mark.handle));
            }
        }
        return true;
    }, [patchMessage, deliverDM, notice]);
    dispatchRef.current = dispatchFromBotReply;

    return useMemo(
        () => ({ dmActivityCount, dmBusy, dmBusyBotIds: busyIds, deliverDM, dispatchFromBotReply, runUserBotTurn, cancelDmTurn }),
        [dmActivityCount, dmBusy, busyIds, deliverDM, dispatchFromBotReply, runUserBotTurn, cancelDmTurn],
    );
};

export default useBotMailbox;
