/** The work behind an answer: its thinking, the tools it used and what they wrote, as one line that opens. */

import React, { useMemo, useSyncExternalStore } from 'react';
import type { TurnTrace } from '../../../services/trade/chatStore';
import { getPayloadWriteFailure } from '../../../services/trade/toolPayloadStore';
import { buildDescriptiveWorkSummary } from '../../../services/trade/toolVisualCore';
import type { ToolAction } from '../../../types/message';
import type { WireAuditEntry } from '../../../types/provider';
import { buildActivityTrain } from '../../../utils/activityTrainCore';
import { getHarnessSettings, subscribeHarnessSettings } from '../../../utils/harnessSettings';
import { tipForSeed } from '../../../utils/tradingTips';
import { isHarnessNoticeLine, pairToolRows, turnActivityLabel } from '../../../utils/turnStatus';
import ToolActionsRow from '../../chat/ToolActionsRow';
import AnalyzedRow from '../../shared/AnalyzedRow';
import { Lightbulb } from '../../shared/Icons';
import ReasoningRow from '../../shared/ReasoningRow';
import ToolActivityRow from '../../shared/ToolActivityRow';
import WireAuditRow from '../../shared/WireAuditRow';
import { HeldInterceptBanner } from '../timeline/HeldInterceptBanner';
import { splitReasoningIncremental } from '../timeline/reasoningSplit';
import { TurnTraceDetails } from '../timeline/TurnTraceDetails';
import { WriteReceiptRows } from '../timeline/WriteReceiptRows';

/** Only the fields this reads, so both the chart's chat and the Chat page can pass their own rows. */
export interface ChatWorkView {
    id: string;
    reasoning?: string;
    tools: string[];
    streaming?: boolean;
    /** The answer so far. */
    text?: string;
    actions?: ToolAction[];
    /** How long the work took, in ms. Set when the turn ends. */
    workedMs?: number;
    /** When the turn started, in ms. */
    startedAt?: number;
    /** When the row was stored, in ms. */
    at?: number;
    /** The stored result of each line in `tools`, in the same order. */
    toolIds?: string[];
    /** What a slow call is doing. Not in `tools`, where it would look like a finished call. */
    liveProgress?: string;
    /** What was sent to the model, for each call. Tells why there is no thinking. */
    wireAudit?: WireAuditEntry[];
    /** Set when the turn ends. */
    trace?: TurnTrace;
}

const WRITE_FAILURE_NOTES = {
    quota: 'Some tool output was not kept — browser storage refused the write.',
    budget: 'Some tool output was not kept — the payload store is at its ceiling.',
    error: 'Some tool output was not kept — a tool result could not be saved.',
} as const;

/** Thinking and tools in the order they happened. `thinking` is true while the last piece is still being written. */
const interleave = (entry: ChatWorkView, reasoning: string, thinking: boolean, startedAt?: number): React.ReactNode[] => {
    const segs = splitReasoningIncremental(entry.id, reasoning);
    const markerCount = segs.length - 1;
    const nodes: React.ReactNode[] = [];
    let buf: string[] = [];
    let toolCursor = 0;
    let bufStart = 0;
    const idBuf: string[] = [...(entry.toolIds ?? [])];
    const pushTool = (line: string): void => {
        if (buf.length === 0) bufStart = toolCursor;
        buf.push(line);
        toolCursor += 1;
    };
    const flush = (): void => {
        if (buf.length > 0) {
            const ids = buf.map(() => idBuf.shift() ?? '');
            // Named by its first line, so that later thinking does not remount a row the trader opened.
            nodes.push(<ToolActivityRow key={`tools-${bufStart}`} lines={buf} running={!!entry.streaming} payloadIds={ids} />);
            buf = [];
        }
    };
    for (let s = 0; s < segs.length; s++) {
        if (s > 0 && s - 1 < entry.tools.length) pushTool(entry.tools[s - 1]);
        if (segs[s]?.trim()) {
            flush();
            nodes.push(
                <ReasoningRow
                    key={`thought-${s}`}
                    thinking={segs[s]}
                    variant="step"
                    running={thinking && s === segs.length - 1}
                    persistedMs={s === 0 ? entry.workedMs : undefined}
                    startedAt={startedAt}
                />
            );
        }
    }
    // Tools the reasoning does not mention.
    for (const line of entry.tools.slice(markerCount)) pushTool(line);
    flush();
    return nodes;
};

interface ChatWorkTimelineProps {
    entry: ChatWorkView;
    symbol?: string;
    interval?: string;
}

const ChatWorkTimeline: React.FC<ChatWorkTimelineProps> = ({ entry, symbol, interval }) => {
    const { autoFoldTools, transcriptViewMode } = useSyncExternalStore(
        subscribeHarnessSettings,
        getHarnessSettings,
        getHarnessSettings,
    );
    const effectiveAutoFold = transcriptViewMode === 'audit' ? false : autoFoldTools;
    const hideSettledToolRollup = transcriptViewMode === 'calm';
    const reasoning = entry.reasoning ?? '';
    const turnStreaming = !!entry.streaming;
    const hasAnswerText = Boolean(entry.text && entry.text.trim().length > 0);
    const pairedCalls = useMemo(
        () => pairToolRows(entry.tools.filter(line => !isHarnessNoticeLine(line))),
        [entry.tools],
    );
    const hasCallingTool = turnStreaming && pairedCalls.some(r => r.state === 'calling');
    const running = turnStreaming && (!hasAnswerText || hasCallingTool);
    // From the entry, so the clock does not start again when the row is mounted on another page.
    const startedAt = entry.startedAt ?? entry.at;
    const hasWork = reasoning.trim().length > 0 || entry.tools.length > 0;
    const hasActions = !!(entry.actions && entry.actions.length > 0);
    const wireAudit = entry.wireAudit ?? [];
    const hasWire = wireAudit.length > 0;
    const settled = !entry.streaming;
    const noTrace = settled && reasoning.trim().length === 0;
    /** How the last call was sent, which is the one that wrote the answer. */
    const lastRoute = hasWire ? wireAudit[wireAudit.length - 1] : null;
    // Normally inside the card. Alone only when there is no thinking because none was asked for, so the trader can
    // see why.
    const wireAlone = hasWire && !hasWork && noTrace && lastRoute?.applied === false;
    const hasReasoning = reasoning.length > 0;
    const activity = useMemo(
        () => turnActivityLabel(entry.tools, hasReasoning),
        [entry.tools, entry.tools.length, turnStreaming, hasReasoning, reasoning.length],
    );
    const callCount = pairedCalls.length;
    const ranSummary = callCount > 0 ? `${callCount} tool${callCount === 1 ? '' : 's'}` : null;
    // What the tools read, in words, or the plain list of tools when there are no words for it.
    const { descriptiveSummary, activityOverflowCount } = useMemo(() => {
        const summary = buildDescriptiveWorkSummary(pairedCalls, {
            symbol,
            interval,
            seconds: typeof entry.workedMs === 'number' ? Math.max(1, Math.round(entry.workedMs / 1000)) : null,
        });
        if (summary) return { descriptiveSummary: summary, activityOverflowCount: 0 };
        const { visible, overflowCount } = buildActivityTrain(entry.tools, 64);
        return { descriptiveSummary: visible.length > 0 ? visible.join(' · ') : null, activityOverflowCount: overflowCount };
    }, [pairedCalls, symbol, interval, entry.workedMs, entry.tools]);

    if (!hasWork && !hasActions && !wireAlone) {
        // A tip while there is nothing to show, and the progress line, which also reports waits and retries.
        const liveProgressLine = entry.liveProgress?.trim();
        return running ? (
            <div className="space-y-1">
                <p className="flex items-start gap-1.5 text-ui-dense leading-5 text-zinc-500" data-testid="thinking-placeholder">
                    <Lightbulb className="mt-0.5 h-3 w-3 shrink-0 text-zinc-600" aria-hidden="true" />
                    <span className="min-w-0 break-words">Tip: {tipForSeed(entry.id)}</span>
                </p>
                {liveProgressLine && (
                    <p className="text-ui-dense leading-5 text-zinc-500" data-testid="slow-call-progress">
                        {liveProgressLine}
                    </p>
                )}
            </div>
        ) : null;
    }
    // Only thinking: one line without a card, open while it streams.
    if (callCount === 0 && !hasActions && !wireAlone) {
        const noticeLines = entry.tools.filter(line => isHarnessNoticeLine(line));
        if (reasoning.trim().length > 0 || noticeLines.length > 0) {
            return (
                <div className="my-1 space-y-1.5">
                    {reasoning.trim().length > 0 && (
                        <ReasoningRow thinking={reasoning} running={turnStreaming} persistedMs={entry.workedMs} startedAt={startedAt} settledLabel="thoughtFor" />
                    )}
                    {noticeLines.length > 0 && (
                        <ToolActivityRow lines={noticeLines} running={turnStreaming} payloadIds={noticeLines.map(() => '')} />
                    )}
                </div>
            );
        }
    }
    const nodes = interleave(entry, reasoning, turnStreaming && !hasCallingTool && !hasAnswerText, startedAt);
    const writeFailure = entry.tools.length > 0 ? getPayloadWriteFailure() : null;
    return (
        <div className="my-1.5 space-y-1.5">
            {hasWork && (!hideSettledToolRollup || running) && (
                <AnalyzedRow
                    running={running}
                    summary={ranSummary}
                    persistedMs={entry.workedMs}
                    startedAt={startedAt}
                    activity={activity}
                    autoFold={effectiveAutoFold}
                    toolCount={callCount}
                    descriptiveSummary={descriptiveSummary}
                    activityOverflowCount={activityOverflowCount}
                    foldSummaryTestId={!running && effectiveAutoFold && callCount >= 2 ? 'tool-summary-fold' : undefined}
                >
                    {nodes}
                    {entry.liveProgress && entry.streaming && (
                        <p className="text-ui-dense leading-5 text-zinc-500" data-testid="slow-call-progress">
                            {entry.liveProgress}
                        </p>
                    )}
                    {writeFailure && (
                        <p className="text-ui-dense leading-5 text-zinc-500" data-testid="payload-write-failure">
                            {WRITE_FAILURE_NOTES[writeFailure.kind]}
                        </p>
                    )}
                    {hasWire && (
                        <WireAuditRow entries={wireAudit} noTrace={noTrace} />
                    )}
                    {settled && entry.trace && <TurnTraceDetails trace={entry.trace} />}
                </AnalyzedRow>
            )}
            {wireAlone && (
                <div className="rounded-card border border-hairline bg-surface-panel/50 px-3 py-2.5">
                    <WireAuditRow entries={wireAudit} noTrace={noTrace} />
                </div>
            )}
            {hasActions && (
                <div className="rounded-card border border-hairline bg-surface-panel/50 px-3 py-2.5">
                    <ToolActionsRow actions={entry.actions!} />
                </div>
            )}
            <HeldInterceptBanner toolIds={entry.toolIds ?? []} />
            <WriteReceiptRows toolIds={entry.toolIds ?? []} />
        </div>
    );
};

export default ChatWorkTimeline;
