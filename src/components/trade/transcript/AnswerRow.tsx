import React, { useCallback, useMemo, useState } from 'react';
import { useTurnHandoff } from '../../../hooks/useTurnHandoff';
import type { LoggedTrade } from '../../../types';
import type { Message } from '../../../types/message';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { hasCompactUndo } from '../../../services/trade/compactUndoStore';
import { parseKeyLevels } from '../../../services/trade/keyLevels';
import { proposalSlotOf } from '../../../services/trade/proposalDisposition';
import { readToolPayload } from '../../../services/trade/toolPayloadStore';
import { parseToolVisualsFromPayloads } from '../../../services/trade/toolVisualCore';
import { undoWindowOf } from '../../../services/trade/tradeDecision';
import type { GuardEnforcement } from '../../../services/validation/SessionGuardService';
import { stripInternalContextMarks } from '../../../utils/chatDisplay';
import { formatSeatLabel } from '../../../utils/providerUtils';
import InlineVerdict from '../../analysis/InlineVerdict';
import VerdictAudit, { verdictNeedsAudit } from '../../analysis/VerdictAudit';
import { BotFace } from '../../chat/BotFace';
import AnswerBody from '../../shared/AnswerBody';
import { CopyChip, PinChip } from '../../shared/chatChips';
import Disclosure from '../../shared/Disclosure';
import { InterruptedRunNotice } from '../../shared/InterruptedRunNotice';
import KeyLevelsCard from '../KeyLevelsCard';
import ChatWorkTimeline from '../panels/ChatWorkTimeline';
import { CompactReceiptCard, ContextDiagnosticCard, DoctorDiagnosticCard } from '../panels/DiagnosticCards';
import NextStepStrip from '../panels/NextStepStrip';
import { ProvLine } from '../panels/ProvLine';
import StatsCard from '../panels/StatsCard';
import ToolVisualCard from '../panels/ToolVisualCard';
import { TradeProposalLoggedRow, TradeProposalPendingRow } from '../panels/TradeProposalCard';
import SignalCard, { DeskScorecard, signalIdFromActions, signalRowById } from '../SignalCard';
import { DecisionCards } from './DecisionCards';
import { PlanCard } from './PlanCard';
import type { TranscriptRowActions } from './transcriptActions';

const DESK_FACE = { shape: 'circle', hue: '#b8b3ff' } as const;

const RowAvatar: React.FC<{
    entry: LiveEntry;
    label: string;
    size: number;
    desk: boolean;
    working?: boolean;
    className: string;
}> = ({ entry, label, size, desk, working = false, className }) => (
    <span className={className} title={label} aria-label={label} data-testid="row-avatar">
        <BotFace face={desk ? DESK_FACE : 'auto'} name={entry.speaker ?? 'desk'} size={size} working={working} />
    </span>
);

/** Memoized, so that streamed words do not read the saved tool results again. */
const ToolVisualsRow = React.memo<{
    toolIds?: string[];
    onChangeSymbol?: (symbol: string) => void;
}>(({ toolIds, onChangeSymbol }) => {
    const visuals = useMemo(() => {
        if (!toolIds || toolIds.length === 0) return [];
        const payloads = toolIds
            .map(id => (id ? readToolPayload(id) : null))
            .filter((p): p is NonNullable<typeof p> => p !== null);
        if (payloads.length === 0) return [];
        return parseToolVisualsFromPayloads(payloads);
    }, [toolIds]);

    if (visuals.length === 0) return null;
    return (
        <>
            {visuals.map(visual => (
                <ToolVisualCard
                    key={visual.toolCallId}
                    visual={visual}
                    onJumpToSymbol={onChangeSymbol}
                />
            ))}
        </>
    );
});

const SignalOf: React.FC<{ entry: LiveEntry }> = ({ entry }) => {
    const id = signalIdFromActions(entry.actions);
    const row = id ? signalRowById(id) : null;
    return row ? <SignalCard signal={row.signal} row={row} /> : null;
};

/** The analysis behind an answer: shown in full on a shared conversation, otherwise only its evidence. */
const Verdict: React.FC<{ analysis: NonNullable<Message['analysis']>; projected: boolean }> = ({ analysis, projected }) => {
    if (projected) return <InlineVerdict analysis={analysis} />;
    if (!verdictNeedsAudit(analysis)) return null;
    return (
        <Disclosure
            summary="Inspect evidence & gate"
            label="Inspect evidence and gate"
            testId="inspect-evidence-gate"
            className="mt-1.5"
            summaryClassName="flex cursor-pointer items-center gap-1.5 py-1 text-ui-sm font-semibold text-zinc-500 transition-colors hover:text-zinc-300"
            bodyClassName="mt-1.5 border-t border-hairline pt-1.5"
        >
            <VerdictAudit
                analysis={analysis}
                className="mt-1"
            />
        </Disclosure>
    );
};

export interface AnswerRowProps {
    entry: LiveEntry;
    isLast: boolean;
    /** The question before this answer. */
    prevUserEntry: { id: string; text: string } | null;
    analysisId?: string;
    verdict?: Message;
    projected: boolean;
    symbol: string;
    interval?: string;
    sessionId?: string;
    pinned: boolean;
    hasPinnedSet: boolean;
    awaitingLog: boolean;
    planMode: boolean;
    proposalState?: 'logged' | 'dismissed';
    proposalTick: number;
    trades?: LoggedTrade[];
    sessionGuard?: GuardEnforcement;
}

/** An answer: the work, the text, its cards and the buttons under it. */
export const AnswerRow: React.FC<AnswerRowProps & { act: TranscriptRowActions }> = ({
    entry: e, isLast, prevUserEntry, analysisId, verdict, projected, symbol, interval, sessionId,
    pinned, hasPinnedSet, awaitingLog, planMode, proposalState, proposalTick, trades, sessionGuard, act,
}) => {
    const aiLevels = useMemo(() => parseKeyLevels(e.text), [e.text]);
    const shownText = stripInternalContextMarks(aiLevels?.hadBlock ? aiLevels.clean : e.text);
    const seatLabel = e.speaker ? formatSeatLabel(e.speaker.split(':')[1] ?? e.speaker) : 'desk';
    const isDesk = !e.speaker || e.speaker.trim().toLowerCase() === 'desk';

    const [reveal, setReveal] = useState({ revealed: shownText.length, total: shownText.length });
    const onRevealProgress = useCallback((revealed: number, total: number) => {
        setReveal(prev => (prev.revealed === revealed && prev.total === total ? prev : { revealed, total }));
    }, []);
    const handoffWorking = useTurnHandoff({
        runKey: e.id,
        streaming: !!e.streaming,
        revealedLen: reveal.revealed,
        totalLen: shownText.length,
    });
    const proposalSlot = proposalSlotOf(e, proposalState, !!undoWindowOf(e.id));

    return (
        <div className="group/ai min-w-0 space-y-2.5">
            {(!isDesk || e.streaming) && (
                <div className="flex items-center gap-2">
                    <RowAvatar entry={e} label={seatLabel} size={18} desk={isDesk} working={!!e.streaming} className="shrink-0" />
                    {!isDesk && <span className="truncate text-ui-xs font-medium text-zinc-400">{seatLabel}</span>}
                </div>
            )}
            <div className="min-w-0 space-y-2.5">
                <SignalOf entry={e} />
                <ChatWorkTimeline entry={e} symbol={symbol} interval={interval} />
                {proposalSlot === 'pending' && e.proposal && <TradeProposalPendingRow proposal={e.proposal} />}
                <ToolVisualsRow toolIds={e.toolIds} onChangeSymbol={act.onChangeSymbol} />
                {isLast && !e.streaming && (
                    <NextStepStrip
                        toolIds={e.toolIds}
                        sessionId={sessionId}
                        getMark={act.getMark}
                        send={(text) => act.send(text)}
                    />
                )}
                {e.interrupted && !e.streaming && (
                    <InterruptedRunNotice
                        cause={e.error}
                        onEditPrompt={prevUserEntry?.text ? () => act.setDraftText?.(prevUserEntry.text) : undefined}
                        onTryAgain={prevUserEntry?.text.trim() ? () => { void act.send('', prevUserEntry.id); } : undefined}
                    />
                )}
                <div className="max-w-[68ch] text-ui-base leading-relaxed text-zinc-200" data-testid="chat-answer-prose">
                    {shownText && <AnswerBody text={shownText} streaming={!!e.streaming} onRevealProgress={onRevealProgress} />}
                </div>
                {proposalSlot === 'card' && e.proposal && (
                    <PlanCard
                        entry={e}
                        proposal={e.proposal}
                        act={act}
                        sessionId={sessionId}
                        sessionGuard={sessionGuard}
                        planMode={planMode}
                        awaitingLog={awaitingLog}
                        undoTick={proposalTick}
                    />
                )}
                {proposalSlot === 'logged' && <TradeProposalLoggedRow />}
                {!e.streaming && <DeskScorecard />}
                {verdict?.analysis && <Verdict analysis={verdict.analysis} projected={projected} />}
                {aiLevels && aiLevels.levels.length > 0 && !e.streaming && (
                    <KeyLevelsCard
                        messageId={e.id}
                        levels={aiLevels.levels}
                        symbol={symbol}
                        getMark={act.getMark}
                        onChatLevels={act.onChatLevels}
                        sessionId={sessionId}
                    />
                )}
                {shownText && !e.streaming && !handoffWorking && (
                    <div className="motion-action-bar mt-2 flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="message-action-bar">
                        {isDesk && <RowAvatar entry={e} label={seatLabel} size={16} desk className="mr-0.5 inline-flex shrink-0 items-center opacity-70" />}
                        <CopyChip text={shownText} />
                        {act.onToggleWatch && analysisId && hasPinnedSet && (
                            <PinChip pinned={pinned} onToggle={() => act.onToggleWatch?.(analysisId)} />
                        )}
                        <ProvLine entry={e} />
                    </div>
                )}
                {!shownText && !e.streaming && isDesk && (
                    <RowAvatar entry={e} label={seatLabel} size={16} desk className="inline-flex shrink-0 items-center opacity-70" />
                )}
                <DecisionCards entry={e} act={act} sessionId={sessionId} trades={trades} />
                {e.statsCard && (
                    <StatsCard snapshot={e.statsCard} />
                )}
                {e.contextDiagnostic && (
                    <ContextDiagnosticCard snapshot={e.contextDiagnostic} />
                )}
                {e.doctorDiagnostic && (
                    <DoctorDiagnosticCard snapshot={e.doctorDiagnostic} />
                )}
                {e.compactReceipt && (
                    <CompactReceiptCard
                        snapshot={e.compactReceipt}
                        canUndo={!!(e.compactReceipt.undoId && hasCompactUndo(e.compactReceipt.undoId))}
                        onUndo={e.compactReceipt.undoId && act.onUndoCompact
                            ? () => act.onUndoCompact?.(e.compactReceipt!.undoId!)
                            : undefined}
                    />
                )}
            </div>
        </div>
    );
};
