import { hasNativeTools, type ProviderConfig } from '../../../types/provider';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { isVisionModel } from '../../../utils/modelUtils';
import { intersectGoalPolicy, isBlockedInPlanMode, type SeatToolGrant } from '../../../utils/toolKinds';
import { resolveEffectivePromptProfile } from '../../../constants/prompts/tradingKernel';
import { confirmedForgedToolDefinitions } from '../../tools/forgedTools/callForgedTool';
import { CHART_ACTION_TOOL_DEFS } from './toolSchemas/chartToolSchemas';
import { PANEL_MAIL_TOOLS } from '../PanelMailbox';
import { DESK_TOOL_DEFINITIONS, buildDeskToolCatalogue, initialChartActionNamesFor, initialDeskToolNamesFor, loadableDeskToolNamesFor, turnOneMcpToolNamesFor, withQuantEngineSetting } from './definitions';
import { seatAllows, seatAllowsMcp, seatIsRestricted } from './seatGrant';
import type { DeskToolDefinition } from './types';

/** The tools of the connected MCP servers. None when the servers can't be reached: that must not stop the turn. */
export async function findMcpTools(config: ProviderConfig, planMode: boolean): Promise<DeskToolDefinition[]> {
    if (!hasNativeTools(config.apiFormat)) return [];
    try {
        const { getEnabledMcpToolDefinitions } = await import('../../infrastructure/mcpClientService');
        return withQuantEngineSetting(await getEnabledMcpToolDefinitions({ planMode }), getHarnessSettings().quantEngineEnabled);
    } catch {
        return [];
    }
}

/** A picture of the chart is only offered to a model that can see it, while there is a chart to photograph. */
export const shouldOfferChartImageTool = (
    modelId: string,
    canCaptureChart: boolean,
    capabilities?: Parameters<typeof isVisionModel>[1],
): boolean => canCaptureChart && isVisionModel(modelId, capabilities);

export interface TurnTools {
    /** Chart actions and messages to other seats. */
    extraDefs: DeskToolDefinition[];
    /** What the loop lets this seat call. */
    allowedTools: SeatToolGrant | undefined;
    /** What the prompt tells the model it can call. The same tools, by name. */
    offeredNames: string[];
    /** The list of tools that the model can load later. */
    catalogue: string | undefined;
}

/**
 * Works out which tools a turn may use, from what the seat may call, the chart or mailbox it has, its goal, and plan mode.
 * The prompt and the loop both use this answer, so that a model is never told about a tool that is then refused.
 */
export function resolveTurnTools({ config, allowedTools, goalAllowedTools, planMode, mcpToolDefs, hasChart, canCaptureChart, hasMailbox }: {
    config: ProviderConfig;
    allowedTools: SeatToolGrant | undefined;
    goalAllowedTools: string[] | undefined;
    planMode: boolean;
    mcpToolDefs: DeskToolDefinition[];
    hasChart: boolean;
    canCaptureChart: boolean;
    hasMailbox: boolean;
}): TurnTools {
    const nativeTools = hasNativeTools(config.apiFormat);
    const openInThisMode = (name: string): boolean => !planMode || !isBlockedInPlanMode(name);
    const nameOf = (d: DeskToolDefinition): string => d.function.name;

    // A caller may support only some chart actions, so the seat's own list decides.
    const chartDefs = hasChart
        ? CHART_ACTION_TOOL_DEFS
            .filter(d => seatAllows(allowedTools, nameOf(d)) && openInThisMode(nameOf(d)))
            .filter(d => nameOf(d) !== 'inspect_chart_image'
                || shouldOfferChartImageTool(config.selectedModel, canCaptureChart, config.modelOverrides?.[config.selectedModel]))
        : [];
    const extraDefs = [...chartDefs, ...(hasMailbox ? PANEL_MAIL_TOOLS : [])];
    const forgedNames = confirmedForgedToolDefinitions().map(nameOf);
    const mcpNames = mcpToolDefs.map(nameOf);

    // Only a list gets the extra names. Added to "all", they would turn it into "only these".
    const seatTools: SeatToolGrant | undefined = (hasMailbox || hasChart) && seatIsRestricted(allowedTools)
        ? [...allowedTools, ...extraDefs.map(nameOf), ...forgedNames]
        : allowedTools;
    const allNames = [
        ...DESK_TOOL_DEFINITIONS.map(nameOf),
        ...forgedNames,
        ...extraDefs.map(nameOf),
        ...mcpNames,
    ].filter(openInThisMode);
    // A goal can only take tools away.
    const goalTools = goalAllowedTools?.length ? intersectGoalPolicy(allowedTools, goalAllowedTools, allNames) : null;
    const granted = goalTools ?? seatTools;
    const effective: SeatToolGrant | undefined = !planMode
        ? granted
        : granted === 'all'
            ? allNames
            : Array.isArray(granted) ? granted.filter(openInThisMode) : granted;
    const offeredNames = goalTools
        ? goalTools.filter(n => allNames.includes(n))
        : effective === 'all'
            ? allNames
            : Array.isArray(effective) ? effective.filter(n => allNames.includes(n)) : [];

    // Must match what `createToolOffer` holds back.
    const profile = resolveEffectivePromptProfile(config);
    const firstMcpNames = seatAllowsMcp(effective) ? turnOneMcpToolNamesFor(profile, mcpNames) : [];
    const laterNames = loadableDeskToolNamesFor(nativeTools, effective, planMode, mcpNames, [...initialDeskToolNamesFor(profile), ...firstMcpNames]);
    const firstChartNames = initialChartActionNamesFor(profile);
    const laterChartNames = laterNames.length > 0 && nativeTools
        ? extraDefs.map(nameOf).filter(name => CHART_ACTION_TOOL_DEFS.some(c => nameOf(c) === name)
            && !firstChartNames.has(name)
            && openInThisMode(name))
        : [];
    const catalogueNames = [...laterNames, ...laterChartNames];
    return {
        extraDefs,
        allowedTools: effective,
        offeredNames,
        catalogue: catalogueNames.length > 0 ? buildDeskToolCatalogue(catalogueNames, mcpToolDefs) : undefined,
    };
}
