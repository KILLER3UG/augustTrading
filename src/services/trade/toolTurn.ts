/**
 * One turn of a model with desk tools: stream the reply, run the tools it calls, keep its thinking apart, and end the
 * row correctly. Chat and dock both use it. How the row is stored is up to the caller, through `ToolTurnEvents`.
 * Don't change these four without care:
 * - Stop is checked before the repair of repeated thinking, or a stopped turn would look failed.
 * - The end of the turn reads the cleaned text, or a tool call written as text would show in the chat.
 * - The splitter acts only when it removed something, or an answer that starts with "Verdict:" would be cut.
 * - `resetText` runs after a malformed call, because the text so far was that call and not the answer.
 */

import type { ProviderConfig, WireAuditEntry } from '../../types/provider';
import type { ChatMessage } from '../providers/GenericProviderService';
// The desk tools are large, so they load with the first tool turn.
import type { ToolAction } from '../../types/message';
import type { CapturedEvidence } from '../learning/trainingData/decisionEvidence';
import type { StreamWithDeskToolsOptions } from '../analysis/DeskToolsService';
import { emptyTokenUsage, mergeTokenUsage } from '../../utils/tokenUsage';
import type { TokenUsage } from '../../utils/tokenUsage';
import { splitThinkingFromOutput } from '../../utils/thinkingSplit';
import { detectHarnessEcho, HARNESS_ECHO_RETRY_INSTRUCTION } from '../../utils/harnessEchoGuard';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { formatRetryProgressLine } from '../../utils/retryPolicyCore';
import type { ReasoningEffort } from '../providers/reasoningControls';
export { detectHarnessEcho } from '../../utils/harnessEchoGuard';

const deskService = (): Promise<typeof import('../analysis/DeskToolsService')> => import('../analysis/DeskToolsService');
const captureService = (): Promise<typeof import('../learning/trainingData/captureTurn')> => import('../learning/trainingData/captureTurn');
const evidenceService = (): Promise<typeof import('../learning/trainingData/decisionEvidence')> => import('../learning/trainingData/decisionEvidence');
const captureTurn = (input: Parameters<typeof import('../learning/trainingData/captureTurn').captureTurn>[0]) => captureService().then(m => m.captureTurn(input));
const noteCaptureFailure = (reason: string) => captureService().then(m => m.noteCaptureFailure(reason));

/** Reads evidence from tool results, or null when recording is off or can't be loaded. Then no result is parsed. */
const loadEvidenceReader = async (): Promise<((name: string, text: string) => CapturedEvidence | null) | null> => {
    try {
        const capture = await captureService();
        if (!capture.isCaptureEnabled()) return null;
        const evidence = await evidenceService();
        return evidence.evidenceFromPayload;
    } catch {
        return null;
    }
};

/** What the row should show now. The caller decides how to store it. */
export interface ToolTurnEvents {
    /** Absolute visible text, not an append. A hidden-pass seat sees '' until
     *  it proves it spoke, then the whole answer lands at once. */
    setText(text: string): void;
    addReasoning(chunk: string): void;
    addToolLine(line: string): void;
    /** A transient "still working" line. Never part of the settled trail:
     *  calls are paired one-call-one-row, and a progress line in that grammar
     *  reads as a completed result. */
    addLiveToolLine?(line: string): void;
    /** The model's tool NAME, once per executed call. Separate from the display
     *  line because a caller that checks what a turn looked up must not parse
     *  prose: `calling present_trade…` reads like any other lookup. */
    addToolCall?(name: string): void;
    attachPayload(payload: Parameters<NonNullable<StreamWithDeskToolsOptions['onToolPayload']>>[0]): void;
    addAction(action: Parameters<NonNullable<StreamWithDeskToolsOptions['onToolAction']>>[0]): void;
}

export interface ToolTurnOutcome {
    /** The cleaned answer, ready to show. */
    text: string;
    /** What to hand back to the caller. Equal to `text` except on the pure-echo
     *  path, where the bubble must show only what came after the echoed
     *  reasoning while a panel room still has to carry the whole analysis. */
    carry: string;
    /** The reasoning that should be STORED with the turn (peeled-aware). */
    reasoning: string;
    /** The splitter moved reasoning out of the answer channel. */
    leaked: boolean;
    /** The trader pressed Stop. Check this first; it is no failure. */
    interrupted: boolean;
    /** The trader steered mid-turn (pi-style): their message was injected and
     *  the remaining batch calls skipped with synthetic results. The runner
     *  paints the row via onSteered; this flag tells it the loop SAW it. */
    steered?: boolean;
    /** Stage-1 microcompaction savings across the turn's rounds (chars of
     *  stale bulky tool outputs stubbed before any ceiling math). */
    microCompactChars?: number;
    workedMs: number;
    /** A line the caller should append to its own notice list: this turn had no
     *  separate answer, only its reasoning. */
    notice?: string;
    /** Token counts the PROVIDER reported for this turn, merged across every
     *  round it made. Measured, never inferred: it stays zero when the provider
     *  sent no usage frame, and a zero is a gap rather than a small number. */
    usage: TokenUsage;
    /** How many requests reported their tokens. */
    usageCalls: number;
    /** The thinking effort the turn was really sent with, so that the answer can record it. */
    effort: ReasoningEffort;
    wireAudit?: WireAuditEntry[];
    /**
     * The answer was cut off by the token limit, but a second try completed it. The "stopped early" notice is then not
     * shown.
     */
    recoveredFromTruncation?: boolean;
}

export interface ToolTurnRequest {
    config: ProviderConfig;
    messages: ChatMessage[];
    signal: AbortSignal;
    /** The turn's own start, so a Stop, a failure and a clean finish all report
     *  the same "worked for Ns". */
    startedAt: number;
    effort: ReasoningEffort;
    events: ToolTurnEvents;
    /** Forwarded verbatim to the transport, minus the five callbacks this owns. */
    transport: Omit<
        StreamWithDeskToolsOptions,
        'onReasoning' | 'onToolEvent' | 'onToolCall' | 'onToolPayload' | 'onToolAction' | 'onStreamReset' | 'signal'
    >;
    /** Panel seats: keep the bubble empty while a pure (pass) is still possible.
     *  Passed the RAW accumulator, never the stripped one. */
    keepTextHidden?: (accumulated: string) => boolean;
    /** The Settings memory switch for this turn (prompt index, pre-read hints
     *  and the memory tools all obey it). */
    memoryEnabled?: boolean;
    /** The trader's latest message, for the forget guard. */
    lastUserMessage?: string;
    /**
     * The plan that `present_trade` made in this turn, with its playbook and, if it arrived in time, the market
     * snapshot. Read when the turn ends.
     */
    capturePlan?: () => { planId: string; symbol: string; playbookId: string | null; snapshot?: CaptureSnapshot | null } | null;
}

/** The same shape as `buildDecisionSnapshot` returns. */
export type CaptureSnapshot = {
    regimeId: string | null; regimeText: string | null;
    atr: number | null; atrTf: string | null;
    prevDayHigh: number | null; prevDayLow: number | null;
    sessionVwap: number | null; capturedAt: string;
};

/** What the turn produced before usage is folded in. */
type InnerOutcome = Omit<ToolTurnOutcome, 'usage' | 'usageCalls' | 'effort' | 'wireAudit'>;

/**
 * Runs one turn. The tokens are counted per request of this turn, so a run in the background can't end up in them. A
 * turn without token reports gives zeros.
 */
export const runToolTurn = async (req: ToolTurnRequest): Promise<ToolTurnOutcome> => {
    // The tool lines and actions are also collected for 'Improve future August models' (off by default). An error there
    // never touches the turn.
    const capturedToolLines: string[] = [];
    const capturedActions: ToolAction[] = [];
    const capturedToolTrajectory: Array<{ name: string; args: Record<string, unknown>; ok: boolean }> = [];
    // Evidence from the tool results, only while recording is on.
    const capturedEvidence: CapturedEvidence[] = [];
    const evidenceFromPayload = await loadEvidenceReader();
    const pendingToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
    const teedEvents: ToolTurnEvents = {
        ...req.events,
        addToolLine: line => { capturedToolLines.push(line); req.events.addToolLine(line); },
        addAction: action => { capturedActions.push(action); req.events.addAction(action); },
        attachPayload: payload => {
            if (evidenceFromPayload) {
                try {
                    const evidence = evidenceFromPayload(payload.name, payload.text);
                    if (evidence) capturedEvidence.push(evidence);
                } catch {
                    // A parser fault must never take down the turn.
                }
            }
            req.events.attachPayload(payload);
        },
    };

    let usage = emptyTokenUsage();
    let usageCalls = 0;
    const callerOnUsage = req.transport.onUsage;
    const callerOnToolStart = req.transport.onToolStart;
    const callerOnToolEnd = req.transport.onToolEnd;
    // One entry per request: what each of them asked for.
    const wireAudit: WireAuditEntry[] = [];
    const callerOnWireAudit = req.transport.onWireAudit;
    const turnIntentKey = req.transport.turnIntentKey
        ?? `turn-${req.startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    const outcome = await runToolTurnInner({
        ...req,
        events: teedEvents,
        transport: {
            ...req.transport,
            turnIntentKey,
            onToolStart: call => {
                pendingToolCalls.set(call.id, {
                    name: call.name,
                    args: call.arguments && typeof call.arguments === 'object' ? { ...call.arguments } : {},
                });
                callerOnToolStart?.(call);
            },
            onToolEnd: result => {
                const started = pendingToolCalls.get(result.toolCallId);
                pendingToolCalls.delete(result.toolCallId);
                capturedToolTrajectory.push({
                    name: started?.name ?? result.name,
                    args: started?.args ?? {},
                    ok: result.ok === true,
                });
                callerOnToolEnd?.(result);
            },
            onUsage: (frame: TokenUsage) => {
                usage = mergeTokenUsage(usage, frame);
                usageCalls += 1;
                callerOnUsage?.(frame);
            },
            onWireAudit: (entry: WireAuditEntry) => {
                wireAudit.push(entry);
                callerOnWireAudit?.(entry);
            },
        },
    });
    // The effort and the audit are added here, the one place every path goes through.
    const capturedPlan = req.capturePlan?.() ?? null;
    void captureTurn({
        surface: 'chat',
        symbol: capturedPlan?.symbol ?? null,
        model: { provider: req.config.name || 'unknown', model: req.config.selectedModel },
        effort: req.effort ?? null,
        userText: req.lastUserMessage ?? '',
        finalText: outcome.text ?? '',
        reasoning: outcome.reasoning ?? '',
        toolEvents: capturedToolLines,
        toolTrajectory: capturedToolTrajectory,
        evidence: capturedEvidence,
        actions: capturedActions.flat(),
        // From the structured plan, not from the text of the receipt.
        planId: capturedPlan?.planId ?? null,
        playbookId: capturedPlan?.playbookId ?? null,
        snapshot: capturedPlan?.snapshot ?? null,
    }).then(result => {
        if (!result.ok && result.reason !== 'disabled' && result.reason !== 'desktop-only') {
            noteCaptureFailure(result.reason);
        }
    }).catch(e => {
        noteCaptureFailure(e instanceof Error ? e.message : String(e));
    });

    return {
        ...outcome,
        usage,
        usageCalls,
        effort: req.effort,
        wireAudit: wireAudit.length > 0 ? wireAudit : undefined,
    };
};

const runToolTurnInner = async (req: ToolTurnRequest, attempt = 0): Promise<InnerOutcome> => {
    const { events, signal, startedAt } = req;
    let raw = '';
    let reasoning = '';
    // The loop reports turn-level facts a text stream cannot carry (the
    // generator yields deltas); the recovered flag rides this callback.
    let recoveredFromTruncation = false;
    let steered = false;
    let microCompactChars = 0;
    const visible = (text: string): string => (req.keepTextHidden && req.keepTextHidden(raw) ? '' : text);

    const { streamChatWithDeskTools } = await deskService();
    const stream = streamChatWithDeskTools(req.config, req.messages, {
        ...req.transport,
        memoryEnabled: req.memoryEnabled !== false,
        lastUserMessage: req.lastUserMessage,
        signal,
        // The provider refused the request as too long. The other kind of shortening reports through `onToolEvent`.
        onContextCompact: line => events.addToolLine(line),
        // One line that updates itself while the turn is tried again, instead of one line per try.
        onRetryAttempt: info => events.addLiveToolLine?.(formatRetryProgressLine(req.config.name || 'Provider', info)),
        onStreamReset: () => {
            // The attempt, not the answer: clear the accumulator and repaint,
            // so the corrected turn paints alone instead of concatenating.
            raw = '';
            events.setText(visible(''));
        },
        onReasoning: chunk => { reasoning += chunk; events.addReasoning(chunk); },
        onToolEvent: line => events.addToolLine(line),
        onToolProgress: line => events.addLiveToolLine?.(line),
        onToolCall: name => events.addToolCall?.(name),
        onToolPayload: payload => events.attachPayload(payload),
        onToolAction: action => events.addAction(action),
        onLoopMeta: meta => { recoveredFromTruncation = meta.recoveredFromTruncation; steered = meta.steered === true; microCompactChars = meta.microCompactChars ?? 0; },
    });

    for await (const delta of stream) {
        if (signal.aborted) break;
        raw += delta;
        events.setText(visible(raw));
    }

    const workedMs = Math.max(0, Date.now() - startedAt);
    const full = (await deskService()).stripTextToolCalls(raw);
    // With the desk tools off, no tool call runs. A model may still write one and claim to have read the market, so the
    // row says that nothing ran.
    const toolsOff = req.transport.enabled === false || !getHarnessSettings().deskToolsEnabled;
    const attemptedProtocol = full.trim() !== raw.trim();
    const offNotice = 'Desk tools are OFF for this turn, so nothing was looked up - '
        + 'the seat tried to call a tool and no data came back. Anything it reports is from memory.';

    // An explicit Stop is the user pulling the plug, and it settles FIRST: after
    // it, every other path reads like a failure, and a stopped turn is a
    // half-written answer the trader chose to cut.
    if (signal.aborted) {
        return { text: full, carry: full, reasoning, leaked: false, interrupted: true, ...(steered ? { steered: true } : {}), ...(microCompactChars > 0 ? { microCompactChars } : {}), workedMs };
    }

    const echo = detectHarnessEcho(full);
    if (echo.matched) {
        events.setText('');
        if (attempt === 0) {
            events.addToolLine('harness framing echo detected — retrying cleanly');
            return runToolTurnInner(
                {
                    ...req,
                    messages: [...req.messages, { role: 'user', content: HARNESS_ECHO_RETRY_INSTRUCTION }],
                },
                attempt + 1,
            );
        }
        throw new Error('The model echoed internal harness framing instead of answering. Retry or switch models.');
    }

    const settled = splitThinkingFromOutput(reasoning, full);
    const r = reasoning.trim();
    const f = full.trim();
    // The model repeated its thinking as the answer. Only what came after it counts, and if nothing did, the row says
    // so.
    if (r && settled.output === '' && (f === '' || f.startsWith(r))) {
        const rest = f.slice(r.length).trim();
        const echoNotice = rest ? undefined
            : 'The model streamed only its reasoning this turn — no separate answer came through. Try a lower thinking effort, or ask again.';
        return {
            text: rest,
            carry: rest || f,
            reasoning,
            leaked: false,
            interrupted: false,
            workedMs,
            ...(recoveredFromTruncation ? { recoveredFromTruncation: true } : {}),
            ...(toolsOff && attemptedProtocol
                ? { notice: offNotice }
                : echoNotice ? { notice: echoNotice } : {}),
        };
    }

    const leaked = full.trim() !== settled.output && !!(settled.thinking.trim() || r);
    const text = leaked ? (settled.output || full) : full;
    return {
        text,
        carry: text,
        reasoning: leaked ? (settled.thinking || reasoning) : reasoning,
        leaked,
        interrupted: false,
        ...(steered ? { steered: true } : {}), ...(microCompactChars > 0 ? { microCompactChars } : {}),
        workedMs,
        ...(recoveredFromTruncation ? { recoveredFromTruncation: true } : {}),
        ...(toolsOff && attemptedProtocol ? { notice: offNotice } : {}),
    };
};
