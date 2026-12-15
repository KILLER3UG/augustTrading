/**
 * quantEngineToggle.test.ts — the opt-in K2-CSMF quant engine.
 *
 * Pins: the setting is OFF unless the trader stored an explicit `true`; when
 * OFF the two quant MCP tools are dropped from discovery (matched on the TOOL
 * slug, never the server slug) and the executor refuses a quant name typed
 * anyway; when ON they pass through unchanged. Turn-1 promotion of the trap/
 * news pair is unchanged by the quant tools being present.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { backing } = installStorageShim();
installWindowShim();

const desk = await import('../src/services/analysis/DeskToolsService');
const settings = await import('../src/utils/harnessSettings');

const KEY = 'harness_settings_v1';
const def = (name: string) => ({ type: 'function' as const, function: { name, description: name, parameters: { type: 'object', properties: {} } } });

const SERVER = 'mcp__agentic_trading__';
const discovered = [
    def(`${SERVER}symbol_traps_and_news`),
    def(`${SERVER}macro_news_brief`),
    def(`${SERVER}alpha_symbol_signal`),
    def(`${SERVER}alpha_market_scan`),
    def('mcp__other__web_fetch'),
];

test('quantEngineEnabled is opt-in: only an explicit true turns it on', () => {
    backing.delete(KEY);
    assert.equal(settings.getHarnessSettings().quantEngineEnabled, false, 'absent key → off');
    backing.set(KEY, JSON.stringify({ quantEngineEnabled: 'yes' }));
    assert.equal(settings.getHarnessSettings().quantEngineEnabled, false, 'truthy non-boolean → off');
    backing.set(KEY, JSON.stringify({ quantEngineEnabled: true }));
    assert.equal(settings.getHarnessSettings().quantEngineEnabled, true);
    settings.saveHarnessSettings({ quantEngineEnabled: false });
    assert.equal(settings.getHarnessSettings().quantEngineEnabled, false, 'round-trips through the writer');
    assert.equal(JSON.parse(backing.get(KEY) as string).quantEngineEnabled, false);
    backing.delete(KEY);
});

test('quant tools are recognised by tool slug, never by server slug', () => {
    assert.equal(desk.isQuantEngineMcpTool(`${SERVER}alpha_symbol_signal`), true);
    assert.equal(desk.isQuantEngineMcpTool('mcp__any_server__alpha_market_scan'), true);
    assert.equal(desk.isQuantEngineMcpTool('mcp__alpha_symbol_signal__web_fetch'), false);
    assert.equal(desk.isQuantEngineMcpTool('alpha_symbol_signal'), false, 'a bare name is not an MCP tool');
    assert.deepEqual([...desk.QUANT_ENGINE_MCP_TOOL_SLUGS].sort(), ['alpha_market_scan', 'alpha_symbol_signal']);
});

test('OFF drops exactly the quant tools from discovery; ON keeps everything', () => {
    const off = desk.withQuantEngineSetting(discovered, false).map(d => d.function.name);
    assert.deepEqual(off, [`${SERVER}symbol_traps_and_news`, `${SERVER}macro_news_brief`, 'mcp__other__web_fetch']);
    const on = desk.withQuantEngineSetting(discovered, true);
    assert.deepEqual(on.map(d => d.function.name), discovered.map(d => d.function.name));
    assert.notEqual(on, discovered, 'returns a copy, never the caller array');
});

test('with the engine OFF, the quant tools are not deferred into the catalogue either', () => {
    const names = desk.withQuantEngineSetting(discovered, false).map(d => d.function.name);
    const loadable = desk.loadableDeskToolNamesFor(true, 'all', false, names, []);
    assert.equal(loadable.some(n => desk.isQuantEngineMcpTool(n)), false);
    const loadableOn = desk.loadableDeskToolNamesFor(true, 'all', false, discovered.map(d => d.function.name), []);
    assert.ok(loadableOn.includes(`${SERVER}alpha_symbol_signal`), 'ON: one load_tools away at least');
});

test('Turn-1 trap/news promotion on compact_local is unchanged when the engine is OFF', () => {
    const names = desk.withQuantEngineSetting(discovered, false).map(d => d.function.name);
    assert.deepEqual(desk.turnOneMcpToolNamesFor('compact_local', names), [`${SERVER}symbol_traps_and_news`, `${SERVER}macro_news_brief`]);
    assert.deepEqual(desk.turnOneMcpToolNamesFor('standard', names), []);
});

test('the executor refuses a quant tool typed while the engine is OFF', async () => {
    backing.delete(KEY);
    const r = await desk.executeDeskTool({ id: 'q-1', name: `${SERVER}alpha_symbol_signal`, arguments: { symbol: 'BTCUSDT' } }, { allowedTools: 'all' });
    assert.equal(r.ok, false);
    assert.match(r.content, /quant engine is off/);
    // A non-quant MCP name is not caught by this guard (it fails later, for
    // its own reason: no bridge in the test process).
    const other = await desk.executeDeskTool({ id: 'q-2', name: 'mcp__other__web_fetch', arguments: {} }, { allowedTools: 'all' });
    assert.doesNotMatch(other.content, /quant engine is off/);
});

test('with the engine ON, the executor lets the quant call through to MCP routing', async () => {
    backing.set(KEY, JSON.stringify({ quantEngineEnabled: true }));
    const r = await desk.executeDeskTool({ id: 'q-3', name: `${SERVER}alpha_symbol_signal`, arguments: { symbol: 'BTCUSDT' } }, { allowedTools: 'all' });
    assert.doesNotMatch(r.content, /quant engine is off/);
    backing.delete(KEY);
});
