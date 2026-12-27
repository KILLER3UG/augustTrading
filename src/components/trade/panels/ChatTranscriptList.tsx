/**
 * The messages of a chat. Only the rows near the screen are mounted, because a conversation keeps every message.
 * The panel owns the scroll box, and following the newest message.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type FollowOutput, type VirtuosoHandle } from 'react-virtuoso';
import type { LoggedTrade } from '../../../types';
import type { Message } from '../../../types/message';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { proposalStateOf } from '../../../services/trade/proposalDisposition';
import { getStagedTurnRevert, isEntryDimmedByRevert, subscribeTurnRevert } from '../../../services/trade/turnRevertStore';
import type { GuardEnforcement } from '../../../services/validation/SessionGuardService';
import { JUMP_AWAY_PX } from '../../shared/JumpToLatestFab';
import type { TranscriptActions, TranscriptRowActions } from '../transcript/transcriptActions';
import { TranscriptRow } from '../transcript/TranscriptRow';

// Outside the component: a new object or function on each render makes Virtuoso measure every row again.
const INCREASE_VIEWPORT_BY = { top: 600, bottom: 600 } as const;
const computeEntryKey = (_index: number, entry: LiveEntry): string => entry.id;

interface ChatTranscriptListProps extends TranscriptActions {
    layoutMode?: 'desk' | 'chat';
    entries: LiveEntry[];
    /** The panel's scroll box. */
    scrollParent: HTMLElement;
    virtuosoRef: React.Ref<VirtuosoHandle>;
    followOutput: FollowOutput;
    onAtBottomChange: (atBottom: boolean) => void;
    /** Also called for growth too small to change `onAtBottomChange`. */
    onTotalHeightChanged: () => void;
    getAnalysisMessage?: (messageId: string) => Message | undefined;
    /** This chat is a saved conversation, where a row's id is also its message id. */
    resolveVerdictByIdentity?: boolean;
    symbol: string;
    interval?: string;
    pinnedMessageIds?: ReadonlySet<string>;
    sessionId?: string;
    trades?: LoggedTrade[];
    /** The session limits. */
    sessionGuard?: GuardEnforcement;
    planMode?: boolean;
}

const ChatTranscriptList: React.FC<ChatTranscriptListProps> = ({
    layoutMode = 'desk', entries, scrollParent, virtuosoRef, followOutput, onAtBottomChange, onTotalHeightChanged,
    getAnalysisMessage, resolveVerdictByIdentity, symbol, interval, pinnedMessageIds, sessionId, trades, sessionGuard,
    planMode = false, ...actions
}) => {
    // Card decisions are kept outside React, so that they outlive this panel. These counters repaint the cards.
    const [proposalTick, setProposalTick] = useState(0);
    const [decisionTick, setDecisionTick] = useState(0);
    /** The plan whose approval is being saved. */
    const [awaitingLogEntryId, setAwaitingLogEntryId] = useState<string | null>(null);

    // For each row: is a later one still arriving? Its retry button would then stop the running answer.
    const answerStreamingFlags = React.useMemo<boolean[]>(() => {
        const flags = new Array<boolean>(entries.length);
        let seen = false;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            flags[i] = seen;
            if (entries[i].streaming) seen = true;
        }
        return flags;
    }, [entries]);
    // Open on the newest message. A hidden panel has no height, and Virtuoso would wait for ever for a scroll
    // that cannot happen, so there it starts at the top and the panel moves it down once it shows.
    const [initialTopMostItemIndex] = useState<number | { index: 'LAST'; align: 'end' }>(
        () => (scrollParent.clientHeight > 0 ? { index: 'LAST', align: 'end' } : 0),
    );
    const bumpProposalTick = useCallback(() => setProposalTick(t => t + 1), []);
    const bumpDecisionTick = useCallback(() => setDecisionTick(t => t + 1), []);
    const rowActions: TranscriptRowActions = { ...actions, bumpProposalTick, bumpDecisionTick, setAwaitingLogEntryId };
    const actionsRef = useRef(rowActions);
    actionsRef.current = rowActions;

    const [revertTick, setRevertTick] = useState(0);
    useEffect(() => subscribeTurnRevert(() => setRevertTick(t => t + 1)), []);
    const stagedRevert = useMemo(() => {
        void revertTick;
        return sessionId ? getStagedTurnRevert(sessionId) : null;
    }, [sessionId, revertTick]);

    const renderEntry = (i: number, e: LiveEntry): React.ReactNode => {
        const analysisId = resolveVerdictByIdentity && e.role === 'ai' ? e.id : undefined;
        const verdict = e.streaming || e.notice ? undefined
            : (analysisId ? getAnalysisMessage?.(analysisId) : undefined);
        const prev = i > 0 ? entries[i - 1] : undefined;
        const prevUserEntry = prev?.role === 'user' ? { id: prev.id, text: prev.text } : null;
        const dimmedByRevert = isEntryDimmedByRevert(entries, e.id, stagedRevert);
        return (
            <TranscriptRow
                index={i}
                isLast={i === entries.length - 1}
                layoutMode={layoutMode}
                entry={e}
                prevUserEntry={prevUserEntry}
                answerStreaming={answerStreamingFlags[i]}
                analysisId={analysisId}
                verdict={verdict}
                projected={!!resolveVerdictByIdentity}
                symbol={symbol}
                interval={interval}
                sessionId={sessionId}
                pinned={!!(analysisId && pinnedMessageIds?.has(analysisId))}
                hasPinnedSet={!!pinnedMessageIds}
                awaitingLog={awaitingLogEntryId === e.id}
                planMode={planMode}
                dimmedByRevert={dimmedByRevert}
                proposalState={proposalStateOf(e.id)}
                proposalTick={proposalTick}
                decisionTick={decisionTick}
                trades={trades}
                sessionGuard={sessionGuard}
                actionsRef={actionsRef}
            />
        );
    };

    // One function for the whole life of the list: a new one makes Virtuoso mount every row again. `context`
    // is what repaints them.
    const renderEntryRef = useRef(renderEntry);
    renderEntryRef.current = renderEntry;
    const itemContent = useCallback((index: number, entry: LiveEntry) => renderEntryRef.current(index, entry), []);
    const virtuosoContext = useMemo(() => ({
        proposalTick, decisionTick, revertTick, awaitingLogEntryId, pinnedMessageIds, sessionGuard,
        trades, symbol, resolveVerdictByIdentity, answerStreamingFlags, planMode,
    }), [proposalTick, decisionTick, revertTick, awaitingLogEntryId, pinnedMessageIds, sessionGuard, trades, symbol, resolveVerdictByIdentity, answerStreamingFlags, planMode]);

    return (
        <Virtuoso
            ref={virtuosoRef}
            customScrollParent={scrollParent}
            data={entries}
            computeItemKey={computeEntryKey}
            initialTopMostItemIndex={initialTopMostItemIndex}
            followOutput={followOutput}
            atBottomStateChange={onAtBottomChange}
            totalListHeightChanged={onTotalHeightChanged}
            atBottomThreshold={JUMP_AWAY_PX}
            increaseViewportBy={INCREASE_VIEWPORT_BY}
            itemContent={itemContent}
            context={virtuosoContext}
        />
    );
};

export default React.memo(ChatTranscriptList);
