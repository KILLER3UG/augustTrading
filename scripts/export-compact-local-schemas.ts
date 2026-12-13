/**
 * export-compact-local-schemas — writes the EXACT tool schemas a compact_local
 * seat receives on Turn 1 (desk set + chart actions + load_tools), plus every
 * loadable desk schema, as JSON. Consumers (the K2 training corpus builder in
 * Agentic-Trading) validate generated tool calls against this file, so the
 * model is trained on the wire August actually serves.
 *
 * Usage: npx tsx scripts/export-compact-local-schemas.ts <out.json>
 */
import { writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const out = process.argv[2];
if (!out) throw new Error('usage: export-compact-local-schemas.ts <out.json>');
const desk = await import('../src/services/analysis/DeskToolsService');
const deskInitial = desk.initialDeskToolNamesFor('compact_local');
const chartInitial = desk.initialChartActionNamesFor('compact_local');
const pick = (names: Iterable<string>, defs: ReadonlyArray<{ function: { name: string } }>) =>
    [...names].map(n => defs.find(d => d.function.name === n)).filter(Boolean);
const turnOne = [
    ...pick(deskInitial, desk.DESK_TOOL_DEFINITIONS),
    ...pick([...chartInitial].filter(n => n !== 'inspect_chart_image'), desk.CHART_ACTION_TOOL_DEFS),
    desk.LOAD_TOOLS_DEFINITION,
];
const loadable = pick(desk.loadableDeskToolNamesFor(true, 'all', false, [], deskInitial), desk.DESK_TOOL_DEFINITIONS);
const { buildTradeChatSystemPrompt } = await import('../src/constants/prompts/tradingKernel');
const offered = [...turnOne.map(t => (t as { function: { name: string } }).function.name)];
const catalogueNames = desk.loadableDeskToolNamesFor(true, 'all', false, [], deskInitial);
const catalogue = desk.buildDeskToolCatalogue(catalogueNames);
const withMandate = desk.withDeskToolsSystemPrompt(
    [{ role: 'system', content: buildTradeChatSystemPrompt('compact_local') }] as never,
    true, offered, catalogue,
) as Array<{ role: string; content: string }>;
const systemPrompt = withMandate.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
let commit = 'unknown';
try { commit = execSync('git rev-parse --short HEAD').toString().trim(); } catch { /* not a checkout */ }
writeFileSync(out, JSON.stringify({
    source: 'augustTrading',
    commit,
    profile: 'compact_local',
    wire: ['openai tool_calls', '<tool_call>{"name": ..., "arguments": {...}}</tool_call>'],
    turnOneMcpToolSlugs: desk.COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS,
    systemPrompt,
    turnOne,
    loadable,
}, null, 2));
console.log(`turnOne=${turnOne.length} loadable=${loadable.length} commit=${commit} -> ${out}`);
