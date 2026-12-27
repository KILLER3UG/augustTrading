import { rejectedResult } from '../toolResults';
import type { DeskToolHandler } from '../types';

/** Turns an error of the handler into a refusal that names the tool and the reason, so the model can react to it. */
export const rejectOnThrow = (handler: DeskToolHandler): DeskToolHandler => async (call, context, fallback) => {
    try {
        return await handler(call, context, fallback);
    } catch (err) {
        return rejectedResult(call, `${call.name} rejected: ${err instanceof Error ? err.message : String(err)}`);
    }
};
