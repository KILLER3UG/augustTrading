import { hasNativeTools, type ProviderConfig } from '../../../types/provider';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { harnessTurn } from '../../../utils/harnessMarks';
import { sendChatTurn, streamChatRequest, type ChatMessage } from '../../providers/GenericProviderService';
import { carryOverSkillBodies } from '../../providers/shortenChat/skillCarryOver';
import { stepEffortDown } from '../../providers/reasoningControls';
import { clearToolArtifacts } from '../toolArtifactStore';
import { withDeskToolsSystemPrompt } from './deskToolsSystemPrompt';
import { createLiveText } from './liveText';
import { withMemoryHints } from './memoryHintMessage';
import { clearDeskToolCache } from './toolCache';
import { runDeskToolLoop, throwIfStopped } from './toolLoop/runDeskToolLoop';
import { findMcpTools, resolveTurnTools } from './turnTools';
import { compactOutbound } from './compactOutbound';
import type { DeskToolCall, DeskToolLoopResult, DeskToolResult, StreamWithDeskToolsOptions } from './types';

/** Runs `send_message` and `read_message`, which let seats write to each other. Null for any other tool. */
const runMailTool = (call: DeskToolCall, seat: string, { mailbox, mailboxRound, onMailSent }: StreamWithDeskToolsOptions): DeskToolResult | null => {
    if (!mailbox) return null;
    const round = mailboxRound ?? 0;
    const args = call.arguments || {};
    if (call.name === 'send_message') {
        const receipt = mailbox.send(seat, round, { to: args.to, message: args.message });
        const ok = !receipt.startsWith('send_message failed');
        if (ok) onMailSent?.({ from: seat, to: String(args.to ?? '').trim().replace(/^@/, ''), text: String(args.message ?? ''), round });
        return { toolCallId: call.id, name: call.name, ok, content: receipt };
    }
    if (call.name === 'read_message') return { toolCallId: call.id, name: call.name, ok: true, content: mailbox.read(seat) };
    return null;
};

/** The chat after the tool rounds, with a request for the answer in words. */
const messagesForAnswer = (loop: DeskToolLoopResult, producedNothing: boolean, afterToolsNudge: string | undefined): ChatMessage[] => {
    const messages = [...loop.messages];
    if (loop.usedTools.length > 0) {
        messages.push({
            role: 'user',
            content: harnessTurn(afterToolsNudge
                || 'Tool results are above. Continue your Floor turn now from the findings. No JSON, no tool tags.'),
        });
    }
    if (producedNothing) {
        messages.push({
            role: 'user',
            content: harnessTurn('Answer in prose now. Do not call a tool and do not re-reason: '
                + 'write what you already have, and say plainly what you did not look up.'),
        });
    }
    return messages;
};

/**
 * Streams a chat answer from a model that may use the desk tools first. Yields the answer's text. Every chat and analysis
 * request with tools goes through here.
 */
export async function* streamChatWithDeskTools(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: StreamWithDeskToolsOptions = {},
): AsyncGenerator<string, void, unknown> {
    if (options.enabled === false || !getHarnessSettings().deskToolsEnabled) {
        yield* streamChatRequest(config, messages, options);
        return;
    }
    // Market data kept for this turn must not be from an earlier one.
    clearDeskToolCache();

    const outbound = options.memoryEnabled === false ? messages : await withMemoryHints(messages, options.lastUserMessage);
    const {
        defaultSymbol, memoryEnabled, memoryRecipe, lastUserMessage, afterToolsNudge,
        chartInterval, chartLevels, chartDrawings, liveMarkPrice, formingCandle,
        getLiveMarkPrice, getFormingCandle, getChartSnapshot,
        onToolEvent, onToolProgress, onToolCall, onToolStart, onToolEnd, onToolAction, onToolPayload, onToken, onStreamReset,
        allowedTools, goalAllowedTools, trades, mailbox, mailboxSeat, mailboxRound, onMailSent,
        requireFirstToolRound, executePanelTool, captureChartPng, planMode = false,
        // What is left goes to the provider.
        ...chatOptions
    } = options;

    const seat = mailboxSeat || '';
    const mailActive = Boolean(mailbox && seat);
    const nativeTools = hasNativeTools(config.apiFormat);
    const mcpToolDefs = await findMcpTools(config, planMode);
    const tools = resolveTurnTools({
        config, allowedTools, goalAllowedTools, planMode, mcpToolDefs,
        hasChart: Boolean(executePanelTool),
        canCaptureChart: typeof captureChartPng === 'function',
        hasMailbox: mailActive,
    });
    const mailNotice = mailActive
        ? [
            '**FLOOR MESSAGING:** you can direct-message other seats with the send_message tool '
            + '(one recipient per message — use their exact seat name). '
            + 'Read waiting messages with read_message before speaking when told you have unread mail.',
            mailbox?.inboxNotice(seat) || '',
        ].filter(Boolean).join('\n\n')
        : '';

    const live = createLiveText(onStreamReset);
    // Its own id, so that clearing this turn's stored results leaves those of another running turn.
    const artifactOwner = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const running = runDeskToolLoop({
        artifactOwner,
        config,
        messages: withDeskToolsSystemPrompt(outbound, nativeTools, tools.offeredNames, tools.catalogue),
        sendTurn: sendChatTurn,
        streamTurn: streamChatRequest,
        onTextDelta: live.push,
        onToken,
        onStreamReset: live.reset,
        options: chatOptions,
        defaultSymbol,
        sessionId: options.sessionId ?? null,
        chartInterval,
        chartLevels,
        chartDrawings,
        liveMarkPrice,
        formingCandle,
        getLiveMarkPrice,
        getFormingCandle,
        getChartSnapshot,
        nativeTools,
        allowedTools: tools.allowedTools,
        memoryEnabled,
        memoryRecipe,
        lastUserMessage,
        trades,
        takeSteering: options.takeSteering,
        onSteered: options.onSteered,
        requireFirstToolRound,
        planMode,
        initialViewedSkills: options.initialViewedSkills,
        turnIntentKey: options.turnIntentKey,
        extraToolDefs: tools.extraDefs,
        mcpToolDefs,
        executeExtraTool: async call => await executePanelTool?.(call) ?? runMailTool(call, seat, options),
        appendSystemNotice: mailNotice,
        onToolAction,
        onToolCall,
        onToolStart,
        onToolEnd,
        onToolPayload,
        speaker: seat,
        onToolEvent: line => {
            onToolEvent?.(line);
            options.onReasoning?.(`\n[Desk tools] ${line}\n`);
        },
        onToolProgress,
    });
    running.then(live.settle, live.settle);
    yield* live.read();

    void running.finally(() => clearToolArtifacts(artifactOwner)).catch(() => { /* the next line throws the real error */ });
    const loop = await running;
    options.onLoopMeta?.({ recoveredFromTruncation: !!loop.recoveredFromTruncation, steered: !!loop.steered, microCompactChars: loop.microCompactChars });

    if (loop.usedTools.length === 0 && loop.finalText.trim() && !live.streamed) {
        yield loop.finalText;
        return;
    }
    if (live.streamed && !loop.endedWithToolCalls) {
        // The answer is on screen already. After a wipe, late text may have landed on it, so clear and send it once more.
        // Only a caller that can clear its screen gets this, or it would show the answer twice.
        if (onStreamReset && (loop.repaintFinal || live.wiped) && loop.finalText.trim()) {
            onStreamReset();
            yield loop.finalText;
        }
        return;
    }
    if (live.wiped) onStreamReset?.();

    // The loop ended on tool results, or with nothing at all: ask once more, for words only.
    const producedNothing = !loop.finalText.trim() && loop.usedTools.length === 0;
    const answerMessages = messagesForAnswer(loop, producedNothing, afterToolsNudge);
    const answerOptions = producedNothing
        ? { ...chatOptions, reasoningEffort: stepEffortDown(chatOptions.reasoningEffort ?? 'high') }
        : chatOptions;
    throwIfStopped(options.signal);
    const compacted = compactOutbound(config, answerMessages, answerOptions.maxTokens, line => onToolEvent?.(line));
    const carried = loop.loadedSkills
        ? carryOverSkillBodies(compacted.messages, loop.loadedSkills, {
            windowTokens: compacted.windowTokens,
            ceilingTokens: compacted.ceilingTokens,
            afterTokens: compacted.afterTokens,
        })
        : null;
    for await (const delta of streamChatRequest(config, carried?.messages ?? compacted.messages, { ...answerOptions, maxTokens: compacted.maxTokens })) {
        onToken?.(delta);
        yield delta;
    }
}
