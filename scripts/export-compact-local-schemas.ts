/**
 * export-compact-local-schemas: writes the tools a compact_local model gets on its first turn, and those it can load,
 * as JSON. The training data builder in Agentic-Trading checks its tool calls against this file.
 * Usage: npx tsx scripts/export-compact-local-schemas.ts <out.json>
 */
import { writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CompactLocalSchemaExport {
    source: 'augustTrading';
    commit: string;
    profile: 'compact_local';
    wire: string[];
    turnOneMcpToolSlugs: readonly string[];
    systemPrompt: string;
    turnOne: ReadonlyArray<{ function: { name: string } }>;
    loadable: ReadonlyArray<{ function: { name: string } }>;
}

const pick = <T extends { function: { name: string } }>(
    names: Iterable<string>,
    defs: ReadonlyArray<T>,
): T[] => [...names].map(n => defs.find(d => d.function.name === n)).filter((d): d is T => Boolean(d));

/** The tools and system prompt, as `DeskToolsService.streamChatWithDeskTools` builds them. */
export const buildCompactLocalSchemaExport = async (commitOverride?: string): Promise<CompactLocalSchemaExport> => {
    const desk = await import('../src/services/analysis/DeskToolsService');
    const { buildTradeChatSystemPrompt } = await import('../src/constants/prompts/tradingKernel');

    const deskInitial = desk.initialDeskToolNamesFor('compact_local');
    const chartInitial = desk.initialChartActionNamesFor('compact_local');
    const nonVisionChartDefs = desk.CHART_ACTION_TOOL_DEFS.filter(d => d.function.name !== 'inspect_chart_image');

    const turnOne = [
        ...pick(deskInitial, desk.DESK_TOOL_DEFINITIONS),
        ...pick([...chartInitial].filter(n => n !== 'inspect_chart_image'), nonVisionChartDefs),
        desk.LOAD_TOOLS_DEFINITION,
    ];

    const loadableDeskNames = desk.loadableDeskToolNamesFor(true, 'all', false, [], deskInitial);
    const loadableChartNames = nonVisionChartDefs
        .map(d => d.function.name)
        .filter(name => !chartInitial.has(name));
    const loadable = [
        ...pick(loadableDeskNames, desk.DESK_TOOL_DEFINITIONS),
        ...pick(loadableChartNames, nonVisionChartDefs),
    ];

    // All tool names, as in DeskToolsService.streamChatWithDeskTools, so that the prompt is the same.
    const offered = [
        ...desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name),
        ...nonVisionChartDefs.map(d => d.function.name),
    ];
    const catalogueNames = [...loadableDeskNames, ...loadableChartNames];
    const catalogue = desk.buildDeskToolCatalogue(catalogueNames);
    const withMandate = desk.withDeskToolsSystemPrompt(
        [{ role: 'system', content: buildTradeChatSystemPrompt('compact_local') }] as never,
        true, offered, catalogue,
    ) as Array<{ role: string; content: string }>;
    const systemPrompt = withMandate.filter(m => m.role === 'system').map(m => m.content).join('\n\n');

    let commit = commitOverride ?? 'unknown';
    if (commitOverride === undefined) {
        try { commit = execSync('git rev-parse --short HEAD').toString().trim(); } catch { /* not a checkout */ }
    }

    return {
        source: 'augustTrading',
        commit,
        profile: 'compact_local',
        wire: ['openai tool_calls', '<tool_call>{"name": ..., "arguments": {...}}</tool_call>'],
        turnOneMcpToolSlugs: desk.COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS,
        systemPrompt,
        turnOne,
        loadable,
    };
};

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
    const out = process.argv[2];
    if (!out) throw new Error('usage: export-compact-local-schemas.ts <out.json>');
    const payload = await buildCompactLocalSchemaExport();
    writeFileSync(out, JSON.stringify(payload, null, 2));
    console.log(`turnOne=${payload.turnOne.length} loadable=${payload.loadable.length} commit=${payload.commit} -> ${out}`);
}
