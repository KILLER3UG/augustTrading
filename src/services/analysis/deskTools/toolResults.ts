import { harnessNoteLegend } from '../../../utils/harnessMarks';
import { fenceUntrusted } from '../../../utils/untrusted';
import type { DeskToolCall, DeskToolResult } from './types';

/** A result that tells the model its call was refused, and why. */
export const rejectedResult = (call: DeskToolCall, reason: string): DeskToolResult => ({
    toolCallId: call.id,
    name: call.name,
    ok: false,
    content: reason,
});

/** The result as the model sees it: marked as data, so that text inside it is not taken for instructions. */
export const fencedToolResult = (result: DeskToolResult): string => {
    const status = result.ok ? 'ok' : 'error';
    return fenceUntrusted(
        `tool result: ${result.name} (${status})`,
        `### TOOL RESULT: ${result.name} (${status})\n${result.content}`,
        undefined,
        harnessNoteLegend(),
    );
};

export function formatToolResultsForModel(results: DeskToolResult[]): string {
    return results.map(r => fencedToolResult(r)).join('\n\n');
}
