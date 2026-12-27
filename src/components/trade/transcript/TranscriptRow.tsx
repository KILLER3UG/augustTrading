import React from 'react';
import { harnessNoticeDisplay } from '../../../utils/chatDisplay';
import ChatFailureRow from '../../shared/ChatFailureRow';
import { Zap } from '../../shared/Icons';
import { AnswerRow, type AnswerRowProps } from './AnswerRow';
import { hasDecisionCard } from './DecisionCards';
import type { TranscriptRowActions } from './transcriptActions';
import { UserRow } from './UserRow';

interface TranscriptRowProps extends AnswerRowProps {
    index: number;
    layoutMode: 'desk' | 'chat';
    /** This answer, or one after it, is still arriving. */
    answerStreaming: boolean;
    /** The trader is about to rewind past this row. */
    dimmedByRevert: boolean;
    decisionTick: number;
    /** A ref, so that new handlers do not re-render the finished rows. */
    actionsRef: React.RefObject<TranscriptRowActions>;
}

const RowBody: React.FC<TranscriptRowProps> = ({ actionsRef, ...row }) => {
    const { entry: e } = row;
    if (e.role === 'user') {
        return <UserRow entry={e} answerStreaming={row.answerStreaming} sessionId={row.sessionId} act={actionsRef.current} />;
    }
    if (e.notice) {
        return (
            <p className="flex items-center gap-1.5 text-ui-xs text-zinc-500" data-testid="chat-notice">
                <Zap className="h-3 w-3 shrink-0 text-zinc-600" aria-hidden="true" />
                <span>{harnessNoticeDisplay(e.tools[0] ?? 'Harness event') || 'Harness event'}</span>
            </p>
        );
    }
    if (e.error && !e.text) return <ChatFailureRow error={e.error} />;
    return <AnswerRow {...row} act={actionsRef.current} />;
};

/** One message. Finished rows do not render again while the last answer streams in. */
export const TranscriptRow = React.memo<TranscriptRowProps>(row => {
    const { entry: e, index, isLast, layoutMode, analysisId, dimmedByRevert } = row;
    return (
        <div
            className={`chat-fade-in${!isLast ? (layoutMode === 'chat' ? ' pb-8' : ' pb-6') : ''}${dimmedByRevert ? ' opacity-45 transition-opacity' : ''}`}
            data-entry-id={e.id}
            data-message-id={analysisId ?? e.id}
            data-entry-index={index}
            data-reverted-preview={dimmedByRevert ? 'true' : undefined}
            data-testid={`chat-entry-${e.role}`}
        >
            <RowBody {...row} />
        </div>
    );
}, (prev, next) => (
    prev.entry === next.entry
    && prev.index === next.index
    && prev.isLast === next.isLast
    && prev.layoutMode === next.layoutMode
    && prev.answerStreaming === next.answerStreaming
    && prev.analysisId === next.analysisId
    && prev.verdict === next.verdict
    && prev.projected === next.projected
    && prev.symbol === next.symbol
    && prev.interval === next.interval
    && prev.sessionId === next.sessionId
    && prev.pinned === next.pinned
    && prev.hasPinnedSet === next.hasPinnedSet
    && prev.awaitingLog === next.awaitingLog
    && prev.planMode === next.planMode
    && prev.dimmedByRevert === next.dimmedByRevert
    && prev.proposalState === next.proposalState
    && prev.prevUserEntry?.id === next.prevUserEntry?.id
    && prev.prevUserEntry?.text === next.prevUserEntry?.text
    && (!next.entry.proposal || (prev.proposalTick === next.proposalTick && prev.sessionGuard === next.sessionGuard))
    && (!hasDecisionCard(next.entry) || (prev.decisionTick === next.decisionTick && prev.trades === next.trades))
));
