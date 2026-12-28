import { useCallback, useEffect, useMemo, useRef } from 'react';
import { abortConversationRun, beginConversationRun, endConversationRunOwned } from '../../services/trade/chatStore';
import { getActiveUsername } from '../../utils/activeUser';

const NO_CONVERSATION = '__no_conversation__';

const keyOf = (conversationId: string | null | undefined): string => conversationId || NO_CONVERSATION;

/** An answer that is being written. */
export interface ConversationRun {
    controller: AbortController;
    /** Null for a run without a conversation. */
    conversationId: string | null;
    /** The trader who started it. A run never writes into another trader's data. */
    owner: string;
}

/**
 * The running answers, at most one per conversation, and the messages that wait for them. Another conversation on screen
 * changes only the view: a run goes on, and answers where it started.
 */
export const useConversationRuns = (activeConversationId: string | null, setIsAnalysisInProgress: (busy: boolean) => void) => {
    const runsRef = useRef(new Map<string, ConversationRun>());
    /** Outside the run, because they are sent after it ends. */
    const waitingRef = useRef(new Map<string, string[]>());
    /** For async code. Written during render on purpose (docs/engineering/conventions.md). */
    const activeIdRef = useRef(activeConversationId);
    activeIdRef.current = activeConversationId;

    const isRunning = useCallback((conversationId: string | null): boolean => runsRef.current.has(keyOf(conversationId)), []);

    /** Only the conversation on screen counts: a run in the background must not turn Send into Stop. */
    const showProgress = useCallback((): void => {
        setIsAnalysisInProgress(isRunning(activeIdRef.current));
    }, [isRunning, setIsAnalysisInProgress]);

    useEffect(showProgress, [activeConversationId, showProgress]);

    const isCurrent = useCallback((run: ConversationRun): boolean =>
        runsRef.current.get(keyOf(run.conversationId)) === run && !run.controller.signal.aborted, []);

    /** Replaces the conversation's earlier run. */
    const start = useCallback((conversationId: string | null): ConversationRun => {
        const key = keyOf(conversationId);
        runsRef.current.get(key)?.controller.abort();
        const run: ConversationRun = { controller: new AbortController(), conversationId, owner: getActiveUsername() };
        runsRef.current.set(key, run);
        beginConversationRun(conversationId ?? '', run.controller);
        waitingRef.current.delete(key);
        return run;
    }, []);

    /** Does nothing when a newer run has taken over: that one has its own state. */
    const finish = useCallback((run: ConversationRun): void => {
        const key = keyOf(run.conversationId);
        if (runsRef.current.get(key) !== run) return;
        runsRef.current.delete(key);
        if (run.conversationId) endConversationRunOwned(run.conversationId, run.controller);
        showProgress();
    }, [showProgress]);

    const cancelKey = useCallback((key: string): void => {
        const run = runsRef.current.get(key);
        if (!run) {
            // The chat dock may have started it. It registers under the same id.
            if (key !== NO_CONVERSATION) abortConversationRun(key);
            return;
        }
        run.controller.abort();
        if (run.conversationId) abortConversationRun(run.conversationId);
        finish(run);
    }, [finish]);

    const cancelRunsOfOthers = useCallback((): void => {
        const user = getActiveUsername();
        for (const [key, run] of [...runsRef.current]) if (run.owner !== user) cancelKey(key);
    }, [cancelKey]);

    // After every render, because the username is not React state.
    useEffect(cancelRunsOfOthers);

    /** Stops the answer in the given conversation, or in the one on screen. The others go on. */
    const cancel = useCallback((conversationId?: string): void => {
        if (conversationId !== undefined) {
            cancelKey(keyOf(conversationId));
            return;
        }
        cancelKey(keyOf(activeIdRef.current));
        cancelRunsOfOthers();
    }, [cancelKey, cancelRunsOfOthers]);

    /** Keeps a message until the conversation's run ends. */
    const wait = useCallback((conversationId: string | null, text: string): void => {
        const key = keyOf(conversationId);
        waitingRef.current.set(key, [...(waitingRef.current.get(key) ?? []), text]);
    }, []);

    const takeWaiting = useCallback((conversationId: string | null): string[] => {
        const key = keyOf(conversationId);
        const waiting = waitingRef.current.get(key) ?? [];
        waitingRef.current.delete(key);
        return waiting;
    }, []);

    return useMemo(
        () => ({ activeIdRef, isRunning, showProgress, isCurrent, start, finish, cancel, wait, takeWaiting }),
        [isRunning, showProgress, isCurrent, start, finish, cancel, wait, takeWaiting],
    );
};

export type ConversationRuns = ReturnType<typeof useConversationRuns>;

/** When the run on screen ends for any reason, sends what the trader typed meanwhile, as one message. */
export const useSendWaiting = (
    runs: ConversationRuns, activeConversationId: string | null, isAnalysisInProgress: boolean, send: (text: string) => void,
): void => {
    const sendRef = useRef(send);
    sendRef.current = send;
    /** Conversations that had a run. */
    const wasRunningRef = useRef(new Set<string>());
    useEffect(() => {
        const key = keyOf(activeConversationId);
        if (runs.isRunning(activeConversationId)) {
            wasRunningRef.current.add(key);
            return;
        }
        if (!wasRunningRef.current.delete(key)) return;
        const waiting = runs.takeWaiting(activeConversationId);
        if (waiting.length > 0) sendRef.current(waiting.join('\n'));
    }, [runs, activeConversationId, isAnalysisInProgress]);
};
