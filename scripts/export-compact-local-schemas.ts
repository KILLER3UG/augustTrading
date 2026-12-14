/**
 * export-compact-local-schemas — writes the EXACT tool schemas a compact_local
 * seat receives on Turn 1 (desk set + chart actions + load_tools), plus every
 * loadable desk + deferred chart schema, as JSON. Consumers (the K2 training
 * corpus builder in Agentic-Trading) validate generated tool calls against this
 * file, so the model is trained on the exact prompt & wire August serves.
 *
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

/**
 * Build the exact compact_local schema + systemPrompt payload matching live
 * `DeskToolsService.streamChatWithDeskTools` (offered = allToolNames,
 * catalogueNames = [...loadableDeskToolNames, ...loadableChartNames]).
 */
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

    // Parity with DeskToolsService.streamChatWithDeskTools: pass ALL available
    // desk + chart tool names as `offered` so the mandate matches live August,
    // and include both loadable desk tools and the 8 deferred chart actions in
    // the TOOL CATALOGUE.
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
