/**
 * Slash commands the Chat composer answers without an analysis run:
 * `/context`, `/compact`, `/doctor` and `/dream`.
 *
 * Each one writes its result into the conversation as a normal exchange.
 * `/plan` is not here, because it only changes how the next turn runs.
 */

import { Message, MessageRole } from '../../types';
import { ProviderConfig } from '../../types/provider';
import { getPaperAccount } from '../../services/paper/PaperBrokerService';
import { getActiveSession, getPlanMode, isConversationMemoryOff } from '../../services/trade/chatStore';
import { getArmedPlans } from '../../services/trade/levelWatchService';
import { getActiveUsername } from '../../utils/activeUser';

/** How many recent turns `/compact` keeps word for word. */
const COMPACT_KEEP_TURNS = 2;

export interface SlashCommandDeps {
    /** The providers that can answer, in the order they are configured. */
    readyConfigs: ProviderConfig[];
    messagesRef: { current: Message[] };
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;
    activeConversationId: string | null;
    clearComposer: () => void;
    isGlobalMemoryEnabled: boolean;
    isStrategiesEnabled: boolean;
}

/** Append the command and its answer to the conversation. */
const appendExchange = (
    deps: SlashCommandDeps,
    command: string,
    idPrefix: string,
    reply: Partial<Message> & Pick<Message, 'text'>,
): void => {
    deps.updateMessages(prev => [...prev, {
        id: `user-${Date.now()}`,
        role: MessageRole.USER,
        text: command,
        createdAt: new Date().toISOString(),
    }, {
        id: `${idPrefix}-${Date.now() + 1}`,
        role: MessageRole.AI,
        createdAt: new Date().toISOString(),
        ...reply,
    }], deps.activeConversationId);
};

/** The model the desk would answer with now, or null when none is ready. */
const resolveActiveProvider = async (readyConfigs: ProviderConfig[]): Promise<ProviderConfig | null> => {
    const { pickActiveModelConfig, orderReadyByActiveModel } = await import('../../services/infrastructure/ActiveModelConfig');
    return (await pickActiveModelConfig())
        ?? (await orderReadyByActiveModel(readyConfigs))[0]
        ?? readyConfigs[0]
        ?? null;
};

/** `/context`: how much of the model's window this chat uses. */
const runContextCommand = async (deps: SlashCommandDeps): Promise<void> => {
    const [{ collectContextDiagnostic }, { chatSurfaceSystemPrompt }, provider] = await Promise.all([
        import('../../services/trade/diagnosticsRuntime'),
        import('../../services/trade/chatSurface/surfacePrompt'),
        resolveActiveProvider(deps.readyConfigs),
    ]);
    const { activeConversationId } = deps;
    const systemPromptText = chatSurfaceSystemPrompt({
        sessionKey: activeConversationId ?? undefined,
        memoryEnabled: deps.isGlobalMemoryEnabled && !isConversationMemoryOff(activeConversationId),
        strategiesEnabled: deps.isStrategiesEnabled,
    }).text;
    const snapshot = collectContextDiagnostic({
        systemPromptText,
        entries: getActiveSession()?.entries ?? [],
        provider,
    });
    deps.clearComposer();
    appendExchange(deps, '/context', 'ctx', {
        text: '',
        toolEvents: [`Context · ${snapshot.totalTokens.toLocaleString()} / ${snapshot.windowTokens.toLocaleString()} tokens (${snapshot.pctUsed}%) · 0 LLM tokens`],
        contextDiagnostic: snapshot,
    });
};

/** `/compact [focus]`: replace older turns with a checkpoint that can be undone. */
const runCompactCommand = async (deps: SlashCommandDeps, command: string, focus: string): Promise<void> => {
    const [{ compactConversationEntries }, { saveCompactUndo }, { readToolPayload }] = await Promise.all([
        import('../../services/trade/compactCore'),
        import('../../services/trade/compactUndoStore'),
        import('../../services/trade/toolPayloadStore'),
    ]);
    const priorMessages = [...deps.messagesRef.current];
    const paperAccount = await getPaperAccount().catch(() => null);
    const result = compactConversationEntries({
        entries: priorMessages.map(m => ({
            id: m.id,
            role: (m.role === MessageRole.USER ? 'user' : 'ai') as 'user' | 'ai',
            text: m.text ?? '',
            tools: m.toolEvents,
            toolIds: m.toolIds,
            at: Date.parse(m.createdAt || '') || undefined,
        })),
        keepRecentTurns: COMPACT_KEEP_TURNS,
        focus: focus || undefined,
        openPaperPositions: paperAccount?.positions ?? [],
        armedWatches: getArmedPlans().map(p => ({
            symbol: p.symbol,
            direction: p.direction,
            price: p.entry,
            planId: p.planId,
        })),
        toolPayloadLookup: tid => readToolPayload(tid)?.text ?? null,
    });
    deps.clearComposer();
    if (!result.compacted) {
        appendExchange(deps, command, 'compact', {
            text: '',
            toolEvents: [`Compact · ${result.reason ?? 'Nothing older to compact'} · 0 LLM tokens`],
            compactReceipt: result.receipt,
        });
        return;
    }
    const keptIds = new Set(result.retainedEntries.map(e => e.id));
    const undoId = `cmp-${Date.now()}`;
    saveCompactUndo(undoId, { kind: 'chat', targetId: deps.activeConversationId ?? '', messages: priorMessages });
    const checkpoint: Message = {
        id: `compact-${Date.now()}`,
        role: MessageRole.AI,
        text: result.checkpointText,
        compactReceipt: { ...result.receipt, undoId },
        createdAt: new Date().toISOString(),
    };
    deps.updateMessages(() => [checkpoint, ...priorMessages.filter(m => keptIds.has(m.id))], deps.activeConversationId);
};

/** `/doctor`: check that the model, the market feed and the desk are working. */
const runDoctorCommand = async (deps: SlashCommandDeps): Promise<void> => {
    const [{ collectDoctorDiagnostic }, { DEFAULT_SYMBOL }, provider] = await Promise.all([
        import('../../services/trade/diagnosticsRuntime'),
        import('../../config/exchangeEndpoints'),
        resolveActiveProvider(deps.readyConfigs),
    ]);
    const session = getActiveSession();
    const sessionId = session?.id ?? '';
    const snapshot = await collectDoctorDiagnostic({
        provider,
        effort: session?.effort ?? 'auto',
        symbol: session?.symbol ?? DEFAULT_SYMBOL,
        interval: session?.interval ?? '15m',
        sessionId,
        planMode: getPlanMode(sessionId) || getPlanMode(),
    });
    const passCount = snapshot.checks.filter(c => c.status === 'PASS').length;
    deps.clearComposer();
    appendExchange(deps, '/doctor', 'doc', {
        text: '',
        toolEvents: [`Doctor · ${snapshot.overall} (${passCount}/${snapshot.checks.length} PASS) · 0 LLM tokens`],
        doctorDiagnostic: snapshot,
    });
};

/**
 * Run `/context`, `/compact` or `/doctor`. These work with no provider ready.
 * Returns false when the text is none of them.
 */
export const runDiagnosticCommand = async (command: string, deps: SlashCommandDeps): Promise<boolean> => {
    if (/^\/context\b/i.test(command)) {
        await runContextCommand(deps);
        return true;
    }
    const compact = /^\/compact(?:\s+([\s\S]*))?$/i.exec(command);
    if (compact) {
        await runCompactCommand(deps, command, (compact[1] ?? '').trim());
        return true;
    }
    if (/^\/doctor\b/i.test(command)) {
        await runDoctorCommand(deps);
        return true;
    }
    return false;
};

export const isDreamCommand = (command: string): boolean => /^\/dream\b/i.test(command);

/** `/dream`: tidy the notebook now. A change is stored so it can be undone. */
export const runDreamCommand = async (deps: SlashCommandDeps): Promise<void> => {
    const { runMemoryDream, formatDreamResultSummary } = await import('../../services/learning/memoryDream/runMemoryDream');
    const { buildDreamUndoPayload } = await import('../../services/learning/memoryDream/undoMemoryDream');
    const { saveToolPayload } = await import('../../services/trade/toolPayloadStore');
    const result = await runMemoryDream({ manual: true, username: getActiveUsername() || 'default' });
    const summary = formatDreamResultSummary(result);
    const undoDream = buildDreamUndoPayload(result);
    const callId = undoDream ? `dream-${Date.now()}` : '';
    if (undoDream) {
        saveToolPayload({
            toolCallId: callId,
            name: 'memory_dream',
            label: 'Dream',
            ok: result.ran,
            artifact: null,
            text: JSON.stringify({ ok: result.ran, summary, undoDream }),
        });
    }
    deps.clearComposer();
    appendExchange(deps, '/dream', 'dream', {
        text: summary,
        toolEvents: [`Compacted · ${summary}`],
        ...(callId ? { toolIds: [callId] } : {}),
    });
};
