import type { ChatMessage } from '../../../providers/GenericProviderService';
import { isDataUnavailable } from '../../../../utils/harnessMarks';
import { canonicalizeArgsForHash } from '../../toolArgCoercionCore';
import { DESK_TURN_BUDGET_MS, DESK_TURN_WRAPUP_AT } from '../turnBudget';
import { type ToolCallOutcome } from '../types';
import { appendTurnNotice } from './roundMessages';
import { detectConsecutiveToolFailures, detectStalledLoop } from '../stallDetection';
import type { DeskToolCall, DeskToolResult } from '../types';

/** Tools that decide or change something. Rounds without any of them only gather data. */
const DECISION_OR_WRITE_TOOLS = new Set([
    'present_trade', 'decline_trade', 'paper_order', 'draw_on_chart',
    'mark_trade_levels', 'draw_tool_levels', 'watch_price', 'wake_me',
    'memory', 'memory_add', 'memory_update', 'skill_manage', 'skill_write', 'emit_signal',
]);
const MAX_READ_ONLY_ROUNDS = 4;

/** The tool said no. A lookup that only mentions the word "rejected" in its data doesn't count. */
const isRefusal = (result: DeskToolResult | undefined): boolean =>
    result?.ok === false
    && (/^\s*(?:[a-z0-9_ -]+\s+)?(?:rejected|refused):/i.test(result.content ?? '')
        || /"kind"\s*:\s*"typed_repair_rejection"/.test(result.content ?? ''));

/**
 * Watches a turn for a model that gets nowhere: the same call again and again, a call that keeps failing, or many rounds
 * of reading without a decision. Each finding is told to the model once.
 */
export function createLoopGuards(messages: ChatMessage[], onToolEvent?: (line: string) => void) {
    const callHistory: string[] = [];
    const callOutcomeHistory: ToolCallOutcome[] = [];
    let readOnlyRounds = 0;
    let askedToDecide = false;
    let askedToWrapUp = false;

    const record = (calls: DeskToolCall[], results: DeskToolResult[], round: number): void => {
        for (const c of calls) {
            // Sorted keys, so that the same arguments in another order count as the same call.
            const args = typeof c.arguments === 'string' ? c.arguments : canonicalizeArgsForHash(c.arguments ?? {});
            callHistory.push(`${c.name}:${args}`);
            // By id, because the results are not in the order of the calls.
            const outcome = results.find(r => r.toolCallId === c.id);
            callOutcomeHistory.push({
                name: c.name,
                args,
                round,
                dataUnavailable: isDataUnavailable(outcome?.content ?? ''),
                ok: outcome?.ok === true,
                refused: isRefusal(outcome),
            });
        }
    };

    const askForDecision = (names: string[]): void => {
        if (names.length === 0) return;
        if (names.some(n => DECISION_OR_WRITE_TOOLS.has(n))) {
            readOnlyRounds = 0;
            return;
        }
        readOnlyRounds += 1;
        if (readOnlyRounds < MAX_READ_ONLY_ROUNDS || askedToDecide) return;
        askedToDecide = true;
        appendTurnNotice(
            messages,
            'CONVERGE — you have completed 4 consecutive read-only tool rounds without a decision. Synthesize your verdict now from the evidence above, or call present_trade / decline_trade / Wait. An alert exists only once watch_price or wake_me has returned its id; never write that one is armed without it.',
        );
        onToolEvent?.('desk guard · 4 read-only rounds — asking for verdict now');
    };

    /** Call after each round. True when the turn has to stop calling tools. */
    return ({ calls, replays, results, round, elapsedMs }: {
        calls: DeskToolCall[];
        replays: DeskToolResult[];
        results: DeskToolResult[];
        round: number;
        elapsedMs: number;
    }): boolean => {
        record(calls, results, round);
        askForDecision([...calls, ...replays].map(c => c.name));
        if (!askedToWrapUp && elapsedMs >= DESK_TURN_BUDGET_MS * DESK_TURN_WRAPUP_AT) {
            askedToWrapUp = true;
            appendTurnNotice(messages, `TIME — this turn is near its ${Math.round(DESK_TURN_BUDGET_MS / 1000)}s ceiling. Write your reply now from what you already have, and name what you did not get to rather than filling the gap with a guess.`);
        }
        if (detectStalledLoop(callHistory)) {
            appendTurnNotice(messages, 'REPEAT — you have already asked for exactly this and the answer has not changed. Do not call another tool: answer from what is above, and say what is still unknown.');
            onToolEvent?.('desk guard · repeated call — asking for a reply now');
            return true;
        }
        const failedTwice = detectConsecutiveToolFailures(callOutcomeHistory);
        if (failedTwice) {
            appendTurnNotice(messages, JSON.stringify({
                kind: 'tool_stall',
                reason: 'same_tool_failed_twice',
                tool: failedTwice.name,
                args: failedTwice.args,
                instruction: 'Do not call this tool again this turn. Answer from what is above and name what is still unknown; ask the trader if a decision is needed.',
            }));
            onToolEvent?.(`desk guard · ${failedTwice.name} failed twice — structured stall notice`);
            return true;
        }
        return false;
    };
}
