import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SendOptions } from '../../../hooks/useChatAttachments';
import { setAgentChartSink } from '../../../services/infrastructure/agentChartSink';
import type { ChatTurnRunnerDeps } from '../../../services/trade/chatTurn/runnerDeps';
import { createChatTurnRunner } from '../../../services/trade/chatTurnRunner';
import { holdDockSend } from '../../../services/trade/queuedFollowUp';
import { isLocalSlash, slashTemplateOf } from '../../../utils/composerRefs';
import { runSlashCommand, type SlashContext } from './slashCommands';

type Send = (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>;

interface TurnRunner {
    /** Sends a message, or runs a command such as `/compact`. While the workspace opens, the message waits. */
    send: Send;
    runFullAnalysis: () => Promise<void>;
    runHarnessTurn: (signal: string, fullAnalysis?: boolean) => Promise<void>;
}

/** Everything that starts an answer in the panel. While the panel is open, an outside agent can also draw, watch and show
 *  plan cards in the chat on screen. */
export const useTurnRunner = (
    deps: Omit<ChatTurnRunnerDeps, 'sendQueued' | 'effort'> & Pick<SlashContext, 'effort'>,
    chat: Pick<SlashContext, 'session' | 'entries' | 'canonicalRows' | 'modelDrawings' | 'systemPrompt'>,
): TurnRunner => {
    // The runner is built before `send`, so it reaches it through this ref.
    const sendRef = useRef<Send | null>(null);
    // The caller always names the same dependencies, so this list keeps its length.
    const runner = useMemo(
        () => createChatTurnRunner({ ...deps, sendQueued: (raw, opts) => sendRef.current?.(raw, undefined, opts) }),
        Object.values(deps),
    );

    const {
        symbol, interval, provider, effort, attachments, activeId, activeConversationId,
        setDraft, clearAttachments, getChartSnapshot,
    } = deps;
    useEffect(
        () => setAgentChartSink({
            run: runner.runAgentChartTool, getChartSnapshot, symbol, interval,
            chat: activeId, conversationId: activeConversationId,
        }),
        [runner, getChartSnapshot, symbol, interval, activeId, activeConversationId],
    );

    const { session, entries, canonicalRows, modelDrawings, systemPrompt } = chat;
    const send = useCallback<Send>(async (raw, retryOf, opts) => {
        const waiting = holdDockSend(raw, attachments, () => sendRef.current?.(raw, retryOf, { ...opts, held: attachments }));
        if (waiting) {
            if (!retryOf && provider) {
                setDraft('');
                if (!isLocalSlash(raw)) clearAttachments();
            }
            return waiting;
        }
        const template = slashTemplateOf(raw);
        if (!template) return runner.send(raw, retryOf, opts);
        return runSlashCommand(template, raw, {
            symbol,
            interval,
            session,
            entries,
            canonicalRows,
            provider,
            effort,
            modelDrawings,
            getChartSnapshot,
            systemPrompt,
            clearDraft: () => { if (!opts?.held) setDraft(''); },
            send: text => runner.send(text, retryOf, opts),
        });
    }, [
        runner, symbol, interval, session, entries, canonicalRows, provider, effort, modelDrawings, getChartSnapshot,
        systemPrompt, attachments, setDraft, clearAttachments,
    ]);
    sendRef.current = send;

    return { send, runFullAnalysis: runner.runFullAnalysis, runHarnessTurn: runner.runHarnessTurn };
};
