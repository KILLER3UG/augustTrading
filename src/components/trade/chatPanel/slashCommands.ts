/** The slash commands August answers itself, with no model call. The others are expanded and sent. */

import { MessageRole } from '../../../types';
import type { Message } from '../../../types/message';
import type { ProviderConfig } from '../../../types/provider';
import { getPaperAccount } from '../../../services/paper/PaperBrokerService';
import type { ReasoningEffort } from '../../../services/providers/reasoningControls';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import type { ChatSession } from '../../../services/trade/chatSessionTypes';
import * as chatStore from '../../../services/trade/chatStore';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { collectContextDiagnostic } from '../../../services/trade/diagnosticsRuntime';
import * as levelWatch from '../../../services/trade/levelWatchService';
import { getActiveUsername } from '../../../utils/activeUser';
import { expandSlashTemplate, parsePlanSlashArgs, type SlashTemplate } from '../../../utils/composerRefs';
import { buildHandoffCheckpoint } from '../../../utils/handoffCheckpoint';
import type { ChartSnapshot } from '../chart/chartTypes';

export interface SlashContext {
    symbol: string;
    interval: string;
    session: ChatSession;
    /** The chat as shown, including the rows it shares with the Chat page. */
    entries: LiveEntry[];
    /** Those shared rows. Undefined for a chat that lives only here. */
    canonicalRows?: Message[];
    provider: ProviderConfig | null;
    effort: ReasoningEffort;
    modelDrawings?: ChartDrawing[];
    getChartSnapshot?: () => ChartSnapshot | null;
    systemPrompt: () => string;
    clearDraft: () => void;
    send: (text: string) => Promise<void>;
}

const newId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const userEntry = (text: string): LiveEntry => ({ id: newId('u'), role: 'user', text, tools: [], at: Date.now() });

/** Add the command and August's answer to the chat. */
const addAnswer = (sessionId: string, command: string, answer: Partial<LiveEntry>): void => {
    chatStore.mutate(sessionId, st => ({
        ...st,
        updatedAt: Date.now(),
        entries: [
            ...st.entries,
            userEntry(command),
            { id: newId('a'), role: 'ai', text: '', tools: [], at: Date.now(), ...answer },
        ],
    }));
};

/** Replace a conversation shared with the Chat page. App listens for this. */
const replaceConversation = (targetId: string, messages: unknown[]): void => {
    window.dispatchEvent(new CustomEvent('august:undo-compact', { detail: { targetId, messages } }));
};

/** One read-only turn: orders, watches and memory writes are locked until it ends. */
const runPlan = async (request: string, ctx: SlashContext): Promise<void> => {
    const parsed = parsePlanSlashArgs(request);
    if (parsed.action === 'empty') return;
    const sid = ctx.session.id;
    chatStore.setPlanMode(true, sid);
    try {
        await ctx.send(parsed.request);
    } finally {
        chatStore.setPlanMode(false, sid);
    }
};

const runContext = (ctx: SlashContext): void => {
    ctx.clearDraft();
    const snapshot = collectContextDiagnostic({
        systemPromptText: ctx.systemPrompt(),
        entries: ctx.entries,
        provider: ctx.provider,
    });
    addAnswer(ctx.session.id, '/context', {
        tools: [`Context · ${snapshot.totalTokens.toLocaleString()} / ${snapshot.windowTokens.toLocaleString()} tokens (${snapshot.pctUsed}%) · 0 LLM tokens`],
        contextDiagnostic: snapshot,
    });
};

/** Replace the older turns with a checkpoint. The chat as it was is kept for undo. */
const runCompact = async (raw: string, focus: string, ctx: SlashContext): Promise<void> => {
    ctx.clearDraft();
    const [
        { compactConversationEntries },
        { saveCompactUndo },
        { readToolPayload },
    ] = await Promise.all([
        import('../../../services/trade/compactCore'),
        import('../../../services/trade/compactUndoStore'),
        import('../../../services/trade/toolPayloadStore'),
    ]);
    const { session, canonicalRows, symbol, interval } = ctx;
    const sid = session.id;
    const armedWatches = levelWatch.getArmedPlans().map(p => ({
        symbol: p.symbol,
        direction: p.direction,
        price: p.entry,
        planId: p.planId,
    }));
    const pinnedDrawings = [...(ctx.getChartSnapshot?.()?.drawings ?? []), ...(ctx.modelDrawings ?? [])];
    const paperAcct = await getPaperAccount().catch(() => null);
    const result = compactConversationEntries({
        entries: [...ctx.entries],
        keepRecentTurns: 2,
        focus: focus.trim() || undefined,
        activeSymbol: symbol,
        activeInterval: interval,
        pinnedDrawings,
        openPaperPositions: paperAcct?.positions ?? [],
        armedWatches,
        toolPayloadLookup: tid => readToolPayload(tid)?.text ?? null,
    });
    if (!result.compacted) {
        addAnswer(sid, raw.trim(), {
            tools: [`Compact · ${result.reason ?? 'Nothing older to compact'} · 0 LLM tokens`],
            compactReceipt: result.receipt,
        });
        return;
    }
    const undoId = newId('cmp');
    const nowAt = Date.now();
    const checkpointEntry: LiveEntry = {
        id: newId('a'),
        role: 'ai',
        text: result.checkpointText,
        tools: [],
        compactReceipt: { ...result.receipt, undoId },
        at: nowAt,
    };
    const shared = session.conversationId && canonicalRows
        ? { conversationId: session.conversationId, messages: [...canonicalRows] }
        : null;
    saveCompactUndo(undoId, { kind: 'desk', targetId: sid, entries: [...(session.entries ?? [])], ...shared });
    chatStore.mutate(sid, st => ({
        ...st,
        updatedAt: nowAt,
        entries: [checkpointEntry, ...result.retainedEntries],
    }));
    if (!shared) return;
    const keptIds = new Set(result.retainedEntries.map(e => e.id));
    const checkpointMsg: Message = {
        id: checkpointEntry.id,
        role: MessageRole.AI,
        text: result.checkpointText,
        compactReceipt: checkpointEntry.compactReceipt,
        createdAt: new Date(nowAt).toISOString(),
    };
    replaceConversation(shared.conversationId, [checkpointMsg, ...shared.messages.filter(m => keptIds.has(m.id))]);
};

/** Put a compacted chat back as it was. */
export const undoCompact = (undoId: string): void => {
    void import('../../../services/trade/compactUndoStore').then(({ takeCompactUndo }) => {
        const rec = takeCompactUndo(undoId);
        if (!rec) return;
        if (rec.kind === 'desk' && Array.isArray(rec.entries)) {
            chatStore.mutate(rec.targetId, st => ({
                ...st,
                updatedAt: Date.now(),
                entries: rec.entries as LiveEntry[],
            }));
            if (rec.conversationId && Array.isArray(rec.messages)) replaceConversation(rec.conversationId, rec.messages);
            return;
        }
        if (rec.kind === 'chat' && Array.isArray(rec.messages)) replaceConversation(rec.targetId, rec.messages);
    });
};

const runDoctor = async (ctx: SlashContext): Promise<void> => {
    ctx.clearDraft();
    const { collectDoctorDiagnostic } = await import('../../../services/trade/diagnosticsRuntime');
    const sid = ctx.session.id;
    const snapshot = await collectDoctorDiagnostic({
        provider: ctx.provider,
        effort: ctx.effort,
        symbol: ctx.symbol,
        interval: ctx.interval,
        sessionId: sid,
        planMode: chatStore.getPlanMode(sid),
        markPrice: ctx.getChartSnapshot?.()?.markPrice ?? null,
        modelDrawings: ctx.modelDrawings,
    });
    const passCount = snapshot.checks.filter(c => c.status === 'PASS').length;
    addAnswer(sid, '/doctor', {
        tools: [`Doctor · ${snapshot.overall} (${passCount}/${snapshot.checks.length} PASS) · 0 LLM tokens`],
        doctorDiagnostic: snapshot,
    });
};

/** Tidy the memory now. What it changed is saved with the answer, so it can be undone. */
const runDream = async (ctx: SlashContext): Promise<void> => {
    ctx.clearDraft();
    const {
        runMemoryDream,
        formatDreamResultSummary,
    } = await import('../../../services/learning/memoryDream/runMemoryDream');
    const { buildDreamUndoPayload } = await import('../../../services/learning/memoryDream/undoMemoryDream');
    const { saveToolPayload } = await import('../../../services/trade/toolPayloadStore');
    const result = await runMemoryDream({ manual: true, username: getActiveUsername() || 'default' });
    window.dispatchEvent(new Event('august-memory-refresh'));
    const summary = formatDreamResultSummary(result);
    const undoDream = buildDreamUndoPayload(result);
    const dreamCallId = undoDream ? newId('dream') : '';
    if (undoDream) {
        saveToolPayload({
            toolCallId: dreamCallId,
            name: 'memory_dream',
            label: 'Dream',
            ok: result.ran,
            artifact: null,
            text: JSON.stringify({ ok: result.ran, summary, undoDream }),
        });
    }
    addAnswer(ctx.session.id, '/dream', {
        text: summary,
        tools: [`Compacted · ${summary}`],
        ...(dreamCallId ? { toolIds: [dreamCallId] } : {}),
    });
};

/** Start a new chat whose first message is a summary of the chart, the plans and the last question. */
const runHandoff = ({ symbol, interval, session, getChartSnapshot }: SlashContext): void => {
    const snap = getChartSnapshot?.();
    const plans = levelWatch.getArmedPlans().filter(pl => pl.symbol === symbol);
    const lastUser = [...(session.entries ?? [])].reverse().find(e => e.role === 'user' && e.text.trim());
    const checkpoint = buildHandoffCheckpoint({
        symbol,
        interval,
        markPrice: snap?.markPrice ?? null,
        drawings: (snap?.drawings ?? []).map(d => ({ shortId: d.shortId, label: d.label, kind: d.kind, points: d.points })),
        plans: plans.map(p => ({ planId: p.planId, symbol: p.symbol, direction: p.direction, entry: p.entry })),
        lastUserText: lastUser?.text ?? null,
    });
    const handoffSid = chatStore.addSession({ kind: 'solo', symbol, title: 'Handoff · ' + symbol });
    chatStore.mutate(handoffSid, st => ({ ...st, entries: [...st.entries, userEntry(checkpoint)] }));
};

export const runSlashCommand = async (template: SlashTemplate, raw: string, ctx: SlashContext): Promise<void> => {
    const rest = raw.trim().slice(`/${template}`.length);
    switch (template) {
        case 'plan': return runPlan(rest, ctx);
        case 'context': return runContext(ctx);
        case 'compact': return runCompact(raw, rest, ctx);
        case 'doctor': return runDoctor(ctx);
        case 'dream': return runDream(ctx);
        case 'handoff': return runHandoff(ctx);
        default: return ctx.send(expandSlashTemplate(template, ctx, rest));
    }
};
