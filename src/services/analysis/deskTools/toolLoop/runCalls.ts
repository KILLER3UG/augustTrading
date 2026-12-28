import { dataUnavailable, findArtifactIdIn, findClipIn } from '../../../../utils/harnessMarks';
import { CACHEABLE_TOOLS, isBlockedInPlanMode, toolLabel, UNTRUSTED_RESULT_TOOLS } from '../../../../utils/toolKinds';
import { executeForgedTool } from '../../../tools/forgedTools/callForgedTool';
import { stampAutoRepairBudgetOnRejection } from '../../toolArgCoercionCore';
import { checkTurnIdempotency, recordTurnIdempotency } from '../../turnIdempotencyCore';
import { digestToolResult } from '../digest';
import { executeDeskTool, executeDeskTools } from '../executor';
import { rejectedResult } from '../toolResults';
import { seatAllows } from '../seatGrant';
import { TERMINAL_DECISION_TOOLS, buildInvalidJsonToolResult, buildLastStepToolRejection, invalidToolCallRawJson } from '../stepRecoveryCore';
import { chartCacheScope, inFlightPrewarm, prewarmKey, toolCacheKey } from '../toolCache';
import { DESK_TURN_BUDGET_MS } from '../turnBudget';
import { withinToolDeadline } from '../toolDeadline';
import type { DeskToolCall, DeskToolContext, DeskToolResult } from '../types';
import { createCommitHolds } from './commitHolds';
import type { SkillsRead } from './skillsRead';
import type { ToolOffer } from './toolOffer';
import type { DeskToolLoopParams } from './types';

/** How often in a turn a model may fix a refused call and send it again. */
const MAX_CALL_REPAIRS = 1;
const NOT_A_FORGED_TOOL = '__not_a_forged_tool__';

const outOfTime = (call: DeskToolCall): DeskToolResult => ({
    toolCallId: call.id,
    name: call.name,
    ok: false,
    content: dataUnavailable(
        toolLabel(call.name),
        `the turn used its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s budget before this lookup could run`,
        'Answer from what you already have and name what you did not get to.',
    ),
});

const lockedInPlanMode = (call: DeskToolCall): DeskToolResult => ({
    toolCallId: call.id,
    name: call.name,
    ok: false,
    content: JSON.stringify({
        ok: false,
        error: 'plan_mode_locked',
        tool: call.name,
        reason: `${call.name} is locked on a /plan turn (read-only). Send the request without /plan to execute or write.`,
    }),
});

/** Tells the display about each result once, as soon as it is there. */
const createReporter = (
    { defaultSymbol, onToolEnd, onToolEvent, onToolPayload }: DeskToolLoopParams,
    toolsRun: Set<string>,
): ((result: DeskToolResult) => void) => {
    const chartSymbol = (defaultSymbol ?? '').trim().toUpperCase();
    const reported = new WeakSet<DeskToolResult>();
    return result => {
        if (reported.has(result)) return;
        reported.add(result);
        if (result.ok) toolsRun.add(result.name);
        onToolEnd?.(result);
        const otherCoin = result.symbol && result.symbol.toUpperCase() !== chartSymbol ? result.symbol : null;
        const label = digestToolResult(result.name, result.ok, result.content, otherCoin);
        onToolEvent?.(label);
        if (!onToolPayload) return;
        const artifact = findArtifactIdIn(result.content);
        const clip = findClipIn(result.content);
        onToolPayload({
            toolCallId: result.toolCallId,
            name: result.name,
            label,
            ok: result.ok,
            artifact,
            ...(clip ? { kept: clip.kept, total: clip.total } : {}),
            text: artifact ? '' : result.content,
        });
    };
};

/** Runs the tool calls of a turn, round by round. */
export function createCallRunner(params: DeskToolLoopParams, { turnIntentKey, artifactOwner, planMode, offer, skills, isOverBudget }: {
    turnIntentKey: string;
    artifactOwner: string;
    planMode: boolean;
    offer: ToolOffer;
    skills: SkillsRead;
    isOverBudget: () => boolean;
}) {
    const { allowedTools, config, defaultSymbol, chartInterval, executeExtraTool, options, onToolCall, onToolEvent, onToolProgress, onToolStart } = params;
    const holdCommit = createCommitHolds(params);
    /** Tools that worked in this turn. The trader's "run X before a signal" rules check it. */
    const toolsRun = new Set<string>();
    let callRepairs = 0;
    /** The model has read text from outside August, such as a web page. Saving facts gets stricter after that. */
    let untrustedSeen = false;

    /** Says on a refused call how many tries are left. */
    const repairStamped = new WeakSet<DeskToolResult>();
    const stampRepairs = (result: DeskToolResult): DeskToolResult => {
        if (result.ok || repairStamped.has(result)) return result;
        repairStamped.add(result);
        const stamped = stampAutoRepairBudgetOnRejection(result.content, Math.max(0, MAX_CALL_REPAIRS - callRepairs));
        if (stamped.isTypedRepair) {
            callRepairs += 1;
            result.content = stamped.content;
        }
        return result;
    };

    const toolContext = (): DeskToolContext => ({
        defaultSymbol,
        sessionId: params.sessionId,
        signal: options?.signal,
        trades: params.trades,
        chartInterval,
        chartLevels: params.chartLevels,
        chartDrawings: params.chartDrawings,
        liveMarkPrice: params.liveMarkPrice,
        formingCandle: params.formingCandle,
        getLiveMarkPrice: params.getLiveMarkPrice,
        getFormingCandle: params.getFormingCandle,
        getChartSnapshot: params.getChartSnapshot,
        artifactOwner,
        // A model that writes tool calls as text can name a tool it was never offered.
        allowedTools,
        memoryEnabled: params.memoryEnabled,
        lastUserMessage: params.lastUserMessage,
        memoryRecipe: params.memoryRecipe,
        untrustedSeen,
        modelName: config.selectedModel,
        providerId: config.id,
        planMode,
    });

    /** Answers a call that may not run, or that has been done already. Null when it may run. */
    const answerWithoutRunning = async (call: DeskToolCall, lastRound: boolean): Promise<DeskToolResult | null> => {
        const brokenJson = invalidToolCallRawJson(call);
        if (brokenJson !== null) return buildInvalidJsonToolResult(call, brokenJson);
        if (lastRound && !TERMINAL_DECISION_TOOLS.has(call.name)) return buildLastStepToolRejection(call);
        if (planMode && isBlockedInPlanMode(call.name)) return lockedInPlanMode(call);
        if ((call.name === 'emit_signal' || call.name === 'present_trade') && !planMode) {
            const hold = await holdCommit(call, toolsRun, skills.names());
            if (hold) return hold;
        }
        const done = checkTurnIdempotency(turnIntentKey, call.name, call.arguments);
        return done && {
            toolCallId: call.id,
            name: call.name,
            ok: done.ok,
            content: `${done.content}\n[idempotent replay — skipped duplicate ${call.name} for this turn]`,
        };
    };

    /** Runs a chart action or a message to another seat. Null when the call is for another tool. */
    const runExtra = async (call: DeskToolCall): Promise<DeskToolResult | null> => {
        if (!executeExtraTool) return null;
        // A question to the trader has its own time limit and handles a stop itself.
        if (call.name !== 'ask_user_input') {
            if (options?.signal?.aborted) return rejectedResult(call, `${call.name} rejected: the turn was stopped before this action ran.`);
            if (isOverBudget()) return outOfTime(call);
        }
        const skill = skills.latest();
        const nameSkill = call.name === 'present_trade'
            && skill
            && typeof call.arguments?.skillSlug !== 'string'
            && typeof call.arguments?.skill_slug !== 'string';
        const result = await executeExtraTool(nameSkill
            ? { ...call, arguments: { ...(call.arguments ?? {}), skillSlug: skill } }
            : call);
        if (!result) return null;
        stampRepairs(result);
        if (result.ok) recordTurnIdempotency(turnIntentKey, call.name, call.arguments, result);
        return result;
    };

    /** Runs a tool that a model wrote and a person approved. Null when no such tool exists. */
    const runForged = async (call: DeskToolCall, overBudget: boolean): Promise<DeskToolResult | null> => {
        if (!seatAllows(allowedTools, call.name)) return rejectedResult(call, `${call.name} rejected: this tool is not available on this seat.`);
        if (overBudget) return outOfTime(call);
        const result = await withinToolDeadline(
            call,
            async signal => (await executeForgedTool(call.name, call, signal ?? options?.signal))
                ?? { toolCallId: call.id, name: call.name, ok: true, content: NOT_A_FORGED_TOOL },
            options?.signal,
        );
        return result.content === NOT_A_FORGED_TOOL ? null : result;
    };

    const runDeskTools = async (calls: DeskToolCall[], report: (r: DeskToolResult) => void): Promise<DeskToolResult[]> => {
        const results = calls.length === 0 ? [] : await executeDeskTools(calls, {
            ...toolContext(),
            prewarmScope: turnIntentKey,
            skillSlugsRead: skills.names(),
            skillReview: skills.review(),
            onSlowCall: label => onToolProgress?.(`${label} · still working…`),
            onResult: r => {
                try {
                    stampRepairs(r);
                    report(r);
                } catch (e) {
                    // An error in the display must not end the turn.
                    console.warn('[DeskTools] onResult listener threw; tool round continues:', e);
                }
            },
        });
        for (const result of results) {
            stampRepairs(result);
            const call = result.ok ? calls.find(c => c.id === result.toolCallId) : undefined;
            if (call) recordTurnIdempotency(turnIntentKey, call.name, call.arguments, result);
        }
        return results;
    };

    return {
        /**
         * For the stream's `onStreamToolCallReady`: starts a read as soon as its call is written, while the model is still
         * writing the rest. The real call then waits for this one.
         */
        prewarm(): (call: DeskToolCall) => void {
            const started = new Set<string>();
            return call => {
                if (!CACHEABLE_TOOLS.has(call.name) || !seatAllows(allowedTools, call.name)) return;
                if ((planMode && isBlockedInPlanMode(call.name)) || options?.signal?.aborted) return;
                const key = prewarmKey(turnIntentKey, toolCacheKey(call, chartCacheScope(defaultSymbol, chartInterval)));
                if (started.has(key) || inFlightPrewarm.has(key)) return;
                started.add(key);
                const work = executeDeskTool(call, toolContext());
                inFlightPrewarm.set(key, work);
                void work.finally(() => {
                    if (inFlightPrewarm.get(key) === work) inFlightPrewarm.delete(key);
                }).catch(() => { /* the real call tries again */ });
            };
        },

        /** Runs one round. `replays` are calls that were answered before; they come first in the results. */
        async run(calls: DeskToolCall[], replays: DeskToolResult[], lastRound: boolean): Promise<{ results: DeskToolResult[]; overBudget: boolean }> {
            const report = createReporter(params, toolsRun);
            for (const c of calls) {
                onToolCall?.(c.name);
                onToolStart?.(c);
                onToolEvent?.(`calling ${toolLabel(c.name)}…`);
            }

            const extra: DeskToolResult[] = [];
            const rest: DeskToolCall[] = [];
            for (const call of calls) {
                const result = await answerWithoutRunning(call, lastRound) ?? await runExtra(call);
                if (!result) { rest.push(call); continue; }
                extra.push(result);
                report(result);
            }

            // Past the time limit nothing new is looked up, but each call still needs an answer.
            const overBudget = isOverBudget();
            const forged: DeskToolResult[] = [];
            const loads: DeskToolResult[] = [];
            const deskCalls: DeskToolCall[] = [];
            for (const call of rest) {
                if (call.name === 'load_tools') {
                    const result = offer.load(call);
                    loads.push(result);
                    report(result);
                } else if (call.name.startsWith('custom_')) {
                    const result = await runForged(call, overBudget);
                    if (!result) continue;
                    forged.push(result);
                    report(result);
                } else {
                    deskCalls.push(call);
                }
            }
            const desk = overBudget ? deskCalls.map(outOfTime) : await runDeskTools(deskCalls, report);

            if (forged.length > 0 || desk.some(r => UNTRUSTED_RESULT_TOOLS.has(r.name) || r.name.startsWith('mcp__'))) {
                untrustedSeen = true;
            }
            const results = [...replays, ...extra, ...forged, ...loads, ...desk];
            // The desk's own refusals come first, then whatever wasn't reported yet.
            desk.forEach(report);
            results.forEach(report);
            return { results, overBudget };
        },
    };
}
