import type { ProviderConfig } from '../../../../types/provider';
import { isBlockedInPlanMode, type SeatToolGrant } from '../../../../utils/toolKinds';
import { resolveEffectivePromptProfile } from '../../../../constants/prompts/tradingKernel';
import { confirmedForgedToolDefinitions } from '../../../tools/forgedTools/callForgedTool';
import { CHART_ACTION_TOOL_DEFS } from '../toolSchemas/chartToolSchemas';
import { DESK_TOOL_DEFINITIONS, LOAD_TOOLS_DEFINITION, SILENT_LEGACY_TOOL_ALIASES, initialChartActionNamesFor, initialDeskToolNamesFor, loadableDeskToolNamesFor, turnOneMcpToolNamesFor } from '../definitions';
import { seatAllows, seatAllowsMcp } from '../seatGrant';
import type { DeskToolCall, DeskToolDefinition, DeskToolResult } from '../types';

export interface ToolOffer {
    /** The tools to send with the next request. Undefined for models that write tool calls as text. */
    forRound: () => DeskToolDefinition[] | undefined;
    /** Answers `load_tools`. The loaded tools are part of the next request. */
    load: (call: DeskToolCall) => DeskToolResult;
}

/**
 * Decides which tools a request carries. To keep requests small, a turn starts with a few tools and a list of the other
 * names. The model asks for more with `load_tools`. A seat with few tools gets all of them at once.
 */
export function createToolOffer({ config, nativeTools, allowedTools, planMode, extraToolDefs, mcpToolDefs }: {
    config: ProviderConfig;
    nativeTools: boolean;
    allowedTools: SeatToolGrant | undefined;
    planMode: boolean;
    extraToolDefs: DeskToolDefinition[];
    mcpToolDefs: DeskToolDefinition[];
}): ToolOffer {
    const openInThisMode = (name: string): boolean => !planMode || !isBlockedInPlanMode(name);
    const profile = resolveEffectivePromptProfile(config);
    const firstDeskNames = initialDeskToolNamesFor(profile);
    const firstChartNames = initialChartActionNamesFor(profile);
    const mcpNames = mcpToolDefs.map(d => d.function.name);
    const firstMcpNames = seatAllowsMcp(allowedTools) ? turnOneMcpToolNamesFor(profile, mcpNames) : [];
    const laterDeskNames = loadableDeskToolNamesFor(nativeTools, allowedTools, planMode, mcpNames, [...firstDeskNames, ...firstMcpNames]);
    const canLoad = laterDeskNames.length > 0;

    const comesLater = (name: string): boolean =>
        canLoad
        && CHART_ACTION_TOOL_DEFS.some(d => d.function.name === name)
        && !firstChartNames.has(name);
    const loadableExtraNames = extraToolDefs
        .map(d => d.function.name)
        .filter(name => comesLater(name) && seatAllows(allowedTools, name) && openInThisMode(name));
    // Old names are not in the list the model sees, but still load when it asks for one.
    const loadableOldNames = nativeTools
        ? DESK_TOOL_DEFINITIONS
            .map(d => d.function.name)
            .filter(name => SILENT_LEGACY_TOOL_ALIASES.has(name) && seatAllows(allowedTools, name) && openInThisMode(name))
        : [];
    const loadable = new Set([...laterDeskNames, ...loadableExtraNames, ...loadableOldNames]);
    const loaded = new Set<string>();

    return {
        forRound() {
            if (!nativeTools) return undefined;
            const deskDefs = canLoad
                ? [
                    ...DESK_TOOL_DEFINITIONS.filter(d => firstDeskNames.includes(d.function.name)),
                    ...DESK_TOOL_DEFINITIONS.filter(d => loaded.has(d.function.name)),
                    ...mcpToolDefs.filter(d => firstMcpNames.includes(d.function.name) || loaded.has(d.function.name)),
                    LOAD_TOOLS_DEFINITION,
                ]
                : [...DESK_TOOL_DEFINITIONS, ...mcpToolDefs];
            const extraDefs = extraToolDefs.filter(d => !comesLater(d.function.name) || loaded.has(d.function.name));
            return [...deskDefs, ...confirmedForgedToolDefinitions(), ...extraDefs]
                // A seat's list of tools never names `load_tools` or the tools of MCP servers.
                .filter(({ function: { name } }) => (name === 'load_tools'
                    || (name.startsWith('mcp__') && seatAllowsMcp(allowedTools))
                    || seatAllows(allowedTools, name))
                    && openInThisMode(name));
        },

        load(call) {
            const raw = call.arguments?.names;
            const requested = Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string') : [];
            const nowLoaded = new Set<string>();
            const unknown: string[] = [];
            const blockedInPlanMode = new Set<string>();
            for (const name of requested) {
                if (!openInThisMode(name)) {
                    blockedInPlanMode.add(name);
                } else if (!loadable.has(name)) {
                    unknown.push(name);
                } else {
                    loaded.add(name);
                    nowLoaded.add(name);
                }
            }
            return {
                toolCallId: call.id,
                name: 'load_tools',
                ok: true,
                content: JSON.stringify({
                    loaded: [...nowLoaded],
                    ...(blockedInPlanMode.size > 0
                        ? { blockedInPlanMode: [...blockedInPlanMode], planModeNote: 'Blocked while Plan Mode (read-only) is active.' }
                        : {}),
                    ...(unknown.length > 0
                        ? { unknown, note: 'Names must come from the TOOL CATALOGUE block.' }
                        : {}),
                }),
            };
        },
    };
}
