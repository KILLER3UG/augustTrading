/**
 * settings_read / settings_update: what an agent the trader connected may
 * change, what waits on the trader's card, and what it can never reach.
 * Everything goes through the bridge's own handler, on the real stores.
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

// A desktop vault with one live connection, so the real caps are testable.
const vault = { id: 'bg-1', venue: 'bitget', mode: 'live', label: 'My Bitget', apiKeyLast4: '9f3c', hasPassphrase: true, enabled: false, maxRiskPct: 1, maxLeverage: 5, maxNotionalUsd: 500, updatedAt: 1 };
const saves: Record<string, unknown>[] = [];
let vaultError = '';
(window as unknown as { electronAPI: unknown }).electronAPI = { exchange: {
    listConnections: async () => ({ ok: true, connections: [{ ...vault }] }),
    saveConnection: async (input: Record<string, unknown>) => {
        if (vaultError) return { ok: false, error: vaultError };
        saves.push(input);
        Object.assign(vault, input);
        return { ok: true, connection: { ...vault } };
    },
} };

const svc = await import('../src/services/infrastructure/agentBridgeService');
const host = await import('../src/services/infrastructure/agentSettingsHost');
const sinkMod = await import('../src/services/infrastructure/agentChartSink');
const paper = await import('../src/services/paper/PaperBrokerService');
const harness = await import('../src/utils/harnessSettings');
const risk = await import('../src/services/trade/riskChangeProposal');
const limits = await import('../src/services/exchange/exchangeLimits');
const ledger = await import('../src/services/trade/autonomyLedger');
const desk = await import('../src/services/analysis/DeskToolsService');

const held: Record<string, unknown> = {};
const provider = { id: 'p1', name: 'P One', apiKey: 'sk-SECRET-KEY', baseUrl: 'https://p1.example/v1', apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false, models: ['m1', 'm2'], selectedModel: 'm1' };
const pair = (key: string, first: unknown) => { held[key] ??= first; return [held[key], (v: unknown) => { held[key] = v; }]; };
const app = () => ({
    hybridIntelligence: pair('hybrid', false), autoCapture: pair('auto', false), entryNotHitCapture: pair('enh', false), globalMemory: pair('mem', true),
    strategyBooks: pair('books', true), algorithmicSummary: pair('as', false), algorithmicInsights: pair('ai', false), summaryCharLimit: pair('limit', 4000),
    customInstructions: pair('ci', { general: [{ id: 'keep', title: 'Style', content: 'short', isActive: true }] }), chatModel: pair('model', 'p1::m1'),
    providers: [provider], updateProvider: async (_id: string, u: object) => { Object.assign(provider, u); },
}) as never;

type Reply = { ok: boolean; error?: string; result?: { ok: boolean; content: string } };
const call = async (name: string, args: Record<string, unknown> = {}, scope = 'full'): Promise<Reply> =>
    await svc.handleAgentRequest({ id: 'r', method: 'tools.call', params: { name, arguments: args }, agent: 'claude', scope }) as Reply;
const update = async (changes: Record<string, unknown>, reason = 'the trader asked') => {
    const res = await call('settings_update', { changes, reason });
    return { ...res, report: res.result ? JSON.parse(res.result.content) : null };
};
const read = async (args: Record<string, unknown> = {}, scope = 'read') => {
    const res = await call('settings_read', args, scope);
    assert.ok(res.ok, res.error);
    return JSON.parse(res.result!.content);
};
/** The desk panel, running the same executor its real sink runs. */
const openDesk = (): (() => void) => sinkMod.setAgentChartSink({
    run: async c => desk.executeDeskTool(c, { allowedTools: 'all' }), symbol: 'BTCUSDT', interval: '1h',
});

beforeEach(() => {
    host.setAppSettingsSource(app);
    risk.__clearRiskChangesForTests();
    vaultError = '';
});

test('the paper limits that blocked the 100x test change in one call, and the broker holds them', async () => {
    const before = (await paper.getPaperAccount()).config;
    assert.deepEqual([before.maxLeverage, before.maxConcurrentPositions], [10, 3]);
    const { ok, report } = await update({ 'paper.maxLeverage': 100, 'paper.maxConcurrentPositions': 5 });
    assert.ok(ok);
    assert.deepEqual(report.changed, [
        { key: 'paper.maxLeverage', from: 10, to: 100 }, { key: 'paper.maxConcurrentPositions', from: 3, to: 5 },
    ]);
    const after = (await paper.getPaperAccount()).config;
    assert.deepEqual({ ...after }, { ...before, maxLeverage: 100, maxConcurrentPositions: 5 }, 'and nothing else moved');
    const feed = (await ledger.listAutonomyRecords()).map(r => r.summary);
    assert.ok(feed.some(s => /claude set paper\.maxLeverage: 10 → 100 — the trader asked/.test(s)), feed.join('\n'));
});

test('one bad value or key and nothing moves', async () => {
    const before = (await paper.getPaperAccount()).config;
    for (const bad of [{ 'paper.maxLeverage': 126 }, { 'paper.maxLeverage': 7.5 }, { 'paper.maxLeverage': '20' }, { 'agentAccess.scope': 'full' }, { __proto__x: 1 }, { 'limits.riskPercent': 50 }]) {
        const res = await update({ 'paper.maxConcurrentPositions': 9, ...bad });
        assert.ok(!res.ok && /nothing was changed/.test(res.error ?? ''), JSON.stringify(bad));
    }
    assert.deepEqual((await paper.getPaperAccount()).config, before);
    assert.ok(!(await call('settings_update', { changes: { 'paper.enabled': false } })).ok, 'a reason is required');
});

test('read access reads settings and changes none', async () => {
    const all = await read();
    assert.deepEqual(Object.keys(all.settings), ['paper', 'limits', 'analysis', 'journal', 'memory', 'instructions', 'models', 'mcp']);
    for (const [name, rows] of Object.entries(all.settings)) assert.ok(Array.isArray(rows), `${name}: ${JSON.stringify(rows)}`);
    const refused = await call('settings_update', { changes: { 'paper.enabled': false }, reason: 'x' }, 'read');
    assert.ok(!refused.ok && /not available/.test(refused.error ?? ''));
    const names = async (scope: string) => ((await svc.handleAgentRequest({ id: 'l', method: 'tools.list', agent: 'a', scope })) as unknown as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name);
    assert.ok((await names('read')).includes('settings_read') && !(await names('read')).includes('settings_update'));
    assert.ok((await names('full')).includes('settings_update'));
});

test('no key, address or secret is in what an agent reads, and none can be set', async () => {
    const said = JSON.stringify(await read());
    for (const secret of ['sk-SECRET-KEY', 'p1.example', '9f3c']) assert.ok(!said.includes(secret), secret);
    for (const key of ['models.p1.apiKey', 'models.p1.baseUrl', 'limits.exchange.bg-1.apiKey', 'limits.exchange.bg-1.mode', 'limits.exchange.bg-1.venue']) {
        assert.ok(!(await update({ [key]: 'x' })).ok, key);
    }
});

test('a real-trade limit only ever reaches a card; the trader\'s confirm writes it', async () => {
    const closed = await update({ 'limits.riskPercent': 2 });
    assert.match(JSON.stringify(closed.report.failed), /desk open in August/);
    const shut = openDesk();
    try {
        const { report } = await update({ 'limits.riskPercent': 2, 'limits.exchange.bg-1.maxLeverage': 20, 'limits.exchange.bg-1.enabled': true });
        assert.deepEqual(report.changed, []);
        assert.equal(report.waitingForTrader.length, 3);
        assert.equal(harness.getHarnessSettings().riskPercent, 1);
        assert.deepEqual([vault.maxLeverage, vault.enabled, saves.length], [5, false, 0], 'the vault was not touched');
        const card = risk.pendingRiskChange('exchange.bg-1.maxLeverage');
        assert.deepEqual([card?.currentValue, card?.proposedValue, card?.direction], [5, 20, 'loosen']);
        assert.match(risk.riskTargetLabel(card!.target), /My Bitget \(live\)/);
        assert.equal(risk.openRiskChanges().length, 3, 'desk_state lists every open card');
    } finally { shut(); }
});

test('the vault write keeps the keys and every other cap, and a refused one says so', async () => {
    await limits.saveExchangeLimit('exchange.bg-1.maxLeverage', 20);
    assert.deepEqual(saves.at(-1), { id: 'bg-1', venue: 'bitget', mode: 'live', maxLeverage: 20 });
    await limits.saveExchangeLimit('exchange.bg-1.enabled', 'on');
    assert.equal(vault.enabled, true);
    vaultError = 'vault locked';
    await assert.rejects(limits.saveExchangeLimit('exchange.bg-1.maxLeverage', 3), /vault locked/);
    assert.equal(vault.maxLeverage, 20);
});

test('which way each new limit moves the risk', () => {
    const way = risk.classifyRiskChange;
    assert.equal(way('riskAmountUsd', 50, 20), 'tighten');
    assert.equal(way('riskAmountUsd', 50, 0), 'loosen', '0 hands sizing back to risk %, which may be larger');
    assert.equal(way('riskAmountUsd', 0, 10), 'loosen');
    assert.equal(way('equityUsd', 1000, 5000), 'loosen');
    assert.equal(way('riskConstitution', 'max 1%', ''), 'loosen');
    assert.equal(way('exchange.x.enabled', 'on', 'off'), 'tighten');
    assert.equal(way('exchange.x.maxNotionalUsd', 500, 100), 'tighten');
});

test('a guard limit the trader never set can be proposed: its "now" is the preset\'s number', () => {
    const res = risk.proposeRiskChange({ target: 'guardMaxTradesPerDay', value: 4, reason: 'r' });
    assert.ok(res.ok && res.proposal.currentValue === 2 && res.proposal.direction === 'loosen', JSON.stringify(res));
    assert.equal(risk.currentRiskValue('guardDailyLossPct'), 2);
});

test('app, harness, journal, prompt and model settings reach the stores Settings reads', async () => {
    const { report } = await update({
        'analysis.hybridIntelligence': true, 'analysis.responseEffort': 'fast', 'paper.maxCorrelatedHeatPct': 5, 'journal.summaryCharLimit': 1200,
        'journal.rule.BTCUSDT': 'always', 'models.p1.selectedModel': 'm2', 'prompt.analysis.master': 'My own prompt', 'analysis.marketVenue': 'okx',
        'instructions.custom': [{ title: 'Style', content: 'long' }, { title: 'New', content: 'x', isActive: false }],
    });
    assert.equal(report?.failed, undefined, JSON.stringify(report));
    assert.equal(held.hybrid, true);
    assert.equal(harness.getHarnessSettings().responseEffort, 'fast');
    assert.equal(harness.getHarnessSettings().preTradeHooks.maxCorrelatedHeatPct, 5);
    assert.equal(harness.getHarnessSettings().preTradeHooks.blockCorrelatedHeat, true);
    assert.deepEqual([held.limit, provider.selectedModel], [1200, 'm2']);
    const general = (held.ci as { general: { id: string; isActive: boolean }[] }).general;
    assert.deepEqual(general.map(i => i.isActive), [true, false]);
    assert.equal(general[0].id, 'keep', 'an instruction keeps its id by title');
    const { settings } = await read({ section: 'journal' });
    assert.equal(settings.journal.find((s: { key: string }) => s.key === 'journal.rule.BTCUSDT').value, 'always');
    assert.equal((await read({ key: 'prompt.analysis.master' })).value, 'My own prompt');
});

test('before the profile loads, an app setting is refused, not lost', async () => {
    host.setAppSettingsSource(() => null);
    const res = await update({ 'memory.globalMemory': false });
    assert.ok(!res.ok && /not loaded your profile/.test(res.error ?? ''), res.error);
    assert.ok((await update({ 'paper.enabled': true })).ok, 'a paper setting needs no profile');
    assert.match(JSON.stringify((await read()).settings.memory), /unreadable/);
});
