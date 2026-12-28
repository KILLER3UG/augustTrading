import { hasNativeTools } from '../../../../types/provider';
import type { ChatRequestOptions, ChatTurnResult } from '../../../providers/GenericProviderService';
import { carryOverSkillBodies } from '../../../providers/shortenChat/skillCarryOver';
import { clearTurnPlan } from '../../../trade/turnPlan';
import { isActionableToolResult, toolActionFromResult } from '../digest';
import { runStreamingTurn } from '../streamingTurn';
import { parseTextToolCalls, stripTextToolCalls } from '../parsers';
import { filterToolsForLastStep } from '../stepRecoveryCore';
import { chartCacheScope } from '../toolCache';
import { DESK_ROUND_MAX_TOKENS, DESK_TURN_BUDGET_MS, MAX_DESK_TOOL_ROUNDS } from '../turnBudget';
import { appendTurnNotice } from './roundMessages';
import { compactOutbound } from '../compactOutbound';
import type { DeskToolCall, DeskToolLoopResult } from '../types';
import { createLoopGuards } from './loopGuards';
import { createRepairs, isCutOff } from './repairs';
import { createRepeatGate } from './repeatGate';
import { appendRound, appendToSystemPrompt } from './roundMessages';
import { createCallRunner } from './runCalls';
import { trackSkillsRead } from './skillsRead';
import { createToolOffer } from './toolOffer';
import type { DeskToolLoopParams } from './types';

const MAX_CALLS_PER_ROUND = 3;

export const throwIfStopped = (signal: AbortSignal | undefined): void => {
    if (!signal?.aborted) return;
    const abort = new Error('The turn was stopped.');
    abort.name = 'AbortError';
    throw abort;
};

/**
 * Lets a model use tools: ask the model, run the tools it calls, add the results to the chat, and ask again, until it
 * answers in words or a limit is reached. In the second case the caller still has to ask for the answer
 * (`endedWithToolCalls`).
 */
export async function runDeskToolLoop(params: DeskToolLoopParams): Promise<DeskToolLoopResult> {
    const {
        config, sendTurn, streamTurn, options, sessionId, allowedTools,
        nativeTools = hasNativeTools(config.apiFormat),
        artifactOwner = '',
        planMode = false,
        speaker = '',
        onTextDelta, onToken, onStreamReset, onToolEvent, onToolAction,
    } = params;
    const turnIntentKey = params.turnIntentKey || `desk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const messages = [...params.messages];
    appendToSystemPrompt(messages, params.appendSystemNotice);

    // Counts only August's own time. A model that thinks for a minute must not be told that its time is up.
    const startedAt = Date.now();
    let modelMs = 0;
    const elapsedMs = (): number => Date.now() - startedAt - modelMs;

    const offer = createToolOffer({
        config, nativeTools, allowedTools, planMode,
        extraToolDefs: params.extraToolDefs ?? [],
        mcpToolDefs: params.mcpToolDefs ?? [],
    });
    const skills = trackSkillsRead(messages, params.initialViewedSkills ?? []);
    const repairs = createRepairs({ reasoningEffort: options?.reasoningEffort, onToolEvent, onStreamReset });
    const repeatGate = createRepeatGate(chartCacheScope(params.defaultSymbol, params.chartInterval));
    const guards = createLoopGuards(messages, onToolEvent);
    const runner = createCallRunner(params, {
        turnIntentKey, artifactOwner, planMode, offer, skills,
        isOverBudget: () => elapsedMs() >= DESK_TURN_BUDGET_MS,
    });

    const usedTools: string[] = [];
    let finalText = '';
    let reasoning = '';
    let steered = false;
    let microCompactChars = 0;

    const requestOptions = (round: number, lastRound: boolean): ChatRequestOptions => {
        const { effort, maxTokens: repairTokens, answerOnly } = repairs.overrides;
        const available = offer.forRound();
        const tools = answerOnly ? undefined : lastRound ? filterToolsForLastStep(available) : available;
        const mustCall = round === 0 && params.requireFirstToolRound && tools?.length;
        const maxTokens = Math.min(options?.maxTokens ?? DESK_ROUND_MAX_TOKENS, DESK_ROUND_MAX_TOKENS);
        return {
            ...options,
            onStreamToolCallReady: streamTurn && !answerOnly ? runner.prewarm() : undefined,
            tools,
            toolChoice: answerOnly ? 'none' : nativeTools ? (mustCall ? 'required' : 'auto') : undefined,
            // A repair may go over the caller's own limit: that limit is why the answer was cut off.
            maxTokens: repairTokens ? Math.max(repairTokens, maxTokens) : maxTokens,
            ...(effort ? { reasoningEffort: effort } : {}),
        };
    };

    for (let round = 0; round < MAX_DESK_TOOL_ROUNDS; round++) {
        const lastRound = round === MAX_DESK_TOOL_ROUNDS - 1;
        const canRetry = (): boolean => !lastRound && !options?.signal?.aborted;
        throwIfStopped(options?.signal);

        const wanted = requestOptions(round, lastRound);
        // Shortened again in every round, because each round adds results.
        const outbound = compactOutbound(config, messages, wanted.maxTokens, onToolEvent);
        microCompactChars += outbound.microCompactChars;
        // Puts back the text of a skill that shortening took out. Only in this request, not in the chat itself.
        const carried = carryOverSkillBodies(outbound.messages, skills.bodies, {
            windowTokens: outbound.windowTokens,
            ceilingTokens: outbound.ceilingTokens,
            afterTokens: outbound.afterTokens,
        });
        const turnOptions = { ...wanted, maxTokens: outbound.maxTokens };
        const askedAt = Date.now();
        let turn: ChatTurnResult;
        try {
            turn = await (streamTurn
                ? runStreamingTurn(streamTurn, config, carried.messages, turnOptions, onTextDelta, onToken, onStreamReset)
                : sendTurn(config, carried.messages, turnOptions)
            ).finally(() => { modelMs += Date.now() - askedAt; });
        } catch (error) {
            if (canRetry() && repairs.afterError(error, messages)) continue;
            throw error;
        }
        reasoning = [reasoning, turn.reasoning].filter(Boolean).join('\n');
        finalText = repairs.wholeText(turn.text || '', round);

        const calls: DeskToolCall[] = turn.toolCalls.length
            ? turn.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments }))
            : parseTextToolCalls(turn.text);

        if (calls.length === 0) {
            const askAgain = canRetry() ? repairs.afterAnswer(turn, finalText, round, outbound.maxTokens) : null;
            if (askAgain) {
                messages.push(...askAgain);
                continue;
            }
            const answer = stripTextToolCalls(finalText);
            // A broken tool call with no round left to fix it: never leave its markup on screen.
            const hadMarkup = answer.trim() !== finalText.trim();
            if (hadMarkup) onStreamReset?.();
            const recovered = repairs.used
                && !isCutOff(turn, finalText)
                && turn.finishReason === 'stop'
                && !!finalText.trim();
            clearTurnPlan(sessionId ?? '');
            return {
                messages,
                finalText: answer.trim()
                    ? answer
                    : hadMarkup
                        ? 'I tried to call a tool but used the wrong format, so nothing ran — ask me again and I will retry with the right call.'
                        : finalText,
                reasoning,
                usedTools,
                endedWithToolCalls: false,
                ...(recovered ? { recoveredFromTruncation: true } : {}),
                ...(steered ? { steered: true } : {}),
                microCompactChars,
                loadedSkills: skills.bodies,
                ...(hadMarkup ? { repaintFinal: true } : {}),
            };
        }

        // The trader typed something meanwhile: skip these calls and let the model read it first.
        const steering = params.takeSteering?.() ?? null;
        if (steering) {
            params.onSteered?.(steering);
            onToolEvent?.('trader steered mid-turn — remaining lookups skipped');
            steered = true;
            const { buildSteerSyntheticMessages } = await import('../../../trade/steeringProtocol');
            messages.push(...buildSteerSyntheticMessages({ assistantMessage: turn.assistantMessage ?? null, text: turn.text }, steering));
            continue;
        }

        const { fresh, replays } = repeatGate.split(calls.slice(0, MAX_CALLS_PER_ROUND));

        // Text written before a tool call is not the answer. Move it to the thinking and clear it from the screen.
        if (streamTurn && (fresh.length > 0 || replays.length > 0)) {
            const words = stripTextToolCalls(turn.text).trim();
            if (words && !turn.reasoning.includes(words)) {
                options?.onReasoning?.(words);
                reasoning = [reasoning, words].filter(Boolean).join('\n');
            }
            onStreamReset?.();
        }

        const { results, overBudget } = await runner.run(fresh, replays, lastRound);
        skills.note(results, fresh);
        repeatGate.settle(results);
        usedTools.push(...results.map(r => r.name));
        if (onToolAction) {
            for (const r of results.filter(isActionableToolResult)) {
                const action = toolActionFromResult(r.name, r.ok, r.content, speaker);
                if (action) onToolAction(action);
            }
        }
        appendRound(messages, turn, results, nativeTools);

        if (overBudget) {
            appendTurnNotice(messages, `TIME IS UP — this turn spent its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s budget, so no further lookups will run. Answer now from what is above, and name what you did not get to.`);
            onToolEvent?.('desk guard · time budget spent — asking for a reply now');
            break;
        }
        if (guards({ calls: fresh, replays, results, round, elapsedMs: elapsedMs() })) break;
    }

    clearTurnPlan(sessionId ?? '');
    return {
        messages,
        finalText: stripTextToolCalls(finalText),
        reasoning,
        usedTools,
        endedWithToolCalls: true,
        ...(steered ? { steered: true } : {}),
        microCompactChars,
        loadedSkills: skills.bodies,
    };
}
