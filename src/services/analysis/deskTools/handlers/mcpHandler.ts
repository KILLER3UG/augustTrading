import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { isQuantEngineMcpTool } from '../definitions';
import { MAX_TOOL_CONTENT_CHARS } from '../toolBudgets';
import { rejectedResult } from '../toolResults';
import { seatAllowsMcp } from '../seatGrant';
import type { DeskToolCall, DeskToolContext, DeskToolResult } from '../types';

/** Runs a tool of a connected MCP server, named `mcp__server__tool`. The trader's server settings decide which are allowed. */
export async function runMcpTool(call: DeskToolCall, context: DeskToolContext): Promise<DeskToolResult> {
    if (!seatAllowsMcp(context.allowedTools)) {
        return rejectedResult(call, `${call.name} rejected: MCP tools are not available on this restricted seat.`);
    }
    // The model isn't offered these when the quant engine is off, but it can still type the name.
    if (isQuantEngineMcpTool(call.name) && !getHarnessSettings().quantEngineEnabled) {
        return rejectedResult(call, `${call.name} rejected: the quant engine is off in Settings → Analysis. Decide without it.`);
    }
    try {
        const { executeMcpTool, getMcpServerForTool } = await import('../../../infrastructure/mcpClientService');
        const { mcpToolAllowedInContext } = await import('../../../../utils/mcpClientCore');
        const server = await getMcpServerForTool(call.name);
        if (!server) return rejectedResult(call, `${call.name} rejected: no configured MCP server owns this tool.`);
        if (!mcpToolAllowedInContext(server, { planMode: context.planMode === true })) {
            return rejectedResult(call, `${call.name} rejected: ${server.name} is write-capable and Plan Mode is active.`);
        }
        const result = await executeMcpTool(call.name, (call.arguments ?? {}) as Record<string, unknown>, {
            planMode: context.planMode === true,
        });
        if (!result.ok) return rejectedResult(call, `${call.name} rejected: ${result.error ?? 'MCP call failed'}`);
        return {
            toolCallId: call.id,
            name: call.name,
            ok: true,
            content: (result.content ?? '').slice(0, MAX_TOOL_CONTENT_CHARS),
        };
    } catch (error) {
        return rejectedResult(call, `${call.name} rejected: ${error instanceof Error ? error.message : String(error)}`);
    }
}
