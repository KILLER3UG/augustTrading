import { dataUnavailable } from '../../../utils/harnessMarks';
import { toolLabel } from '../../../utils/toolKinds';
import { DESK_TOOL_TIMEOUT_MS, SLOW_CALL_NOTICE_MS } from './turnBudget';
import type { DeskToolCall, DeskToolResult } from './types';

/**
 * Runs one tool call with a time limit, and ends it when the turn is stopped. It never throws: providers reject a chat
 * in which a tool call has no result, so a call that ran late or was stopped gets a "data unavailable" result.
 *
 * `work` gets a signal that aborts in both cases. Pass it on, or a change keeps running after the model was told it
 * failed. `onSlow` is called once when the call takes long.
 */
export async function withinToolDeadline(
    call: DeskToolCall,
    work: (signal: AbortSignal) => Promise<DeskToolResult>,
    signal?: AbortSignal,
    timeoutMs: number = DESK_TOOL_TIMEOUT_MS,
    onSlow?: (label: string) => void,
): Promise<DeskToolResult> {
    const label = toolLabel(call.name);
    const unavailable = (reason: string): DeskToolResult => ({
        toolCallId: call.id,
        name: call.name,
        ok: false,
        content: dataUnavailable(label, reason, 'Answer from what you already have and name what you did not get.'),
    });
    if (signal?.aborted) return unavailable('the turn was stopped before this lookup ran');

    return new Promise<DeskToolResult>(resolve => {
        const controller = new AbortController();
        let settled = false;
        const finish = (result: DeskToolResult): void => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            window.clearTimeout(slowTimer);
            signal?.removeEventListener('abort', onStop);
            resolve(result);
        };
        const giveUp = (reason: string): void => {
            controller.abort();
            finish(unavailable(reason));
        };
        const onStop = (): void => giveUp('the turn was stopped while this lookup ran');
        const slowTimer = window.setTimeout(() => {
            if (!settled) onSlow?.(label);
        }, SLOW_CALL_NOTICE_MS);
        const timer = window.setTimeout(
            () => giveUp(`did not answer within ${Math.round(timeoutMs / 1000)}s`),
            timeoutMs,
        );
        signal?.addEventListener('abort', onStop, { once: true });
        work(controller.signal).then(finish, () => finish(unavailable('the lookup threw before it returned')));
    });
}
