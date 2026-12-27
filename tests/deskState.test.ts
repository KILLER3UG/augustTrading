/** `desk_state`: an outside agent with read access can see every part of the desk, and never a key. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage });

const { handleAgentRequest, startAgentBridge } = await import('../src/services/infrastructure/agentBridgeService');
const { deskState, deskStateKeys, DESK_STATE_SECTIONS } = await import('../src/services/trade/deskState');
const { DESK_TOOL_DEFINITIONS } = await import('../src/services/analysis/DeskToolsService');
const { bridgeToolNames } = await import('../src/services/infrastructure/agentBridgeCore');
const { appendSignalEvent, recordSignalResolution, __clearSignalLedgerForTests } = await import('../src/services/signals/signalLedger');
const { appendAutonomyRecord } = await import('../src/services/trade/autonomyLedger');
const { proposeRiskChange, __clearRiskChangesForTests } = await import('../src/services/trade/riskChangeProposal');
const watches = await import('../src/services/trade/watchService');
const levels = await import('../src/services/trade/levelWatchService');

const { proposeSessionPlan, __clearSessionPlansForTests } = await import('../src/services/trade/sessionPlan');
const { getActiveUsername } = await import('../src/utils/activeUser');
const { askedCoin } = await import('../src/utils/symbol');
const { openSignalsReport } = await import('../src/services/signals/openSignals');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let trades: unknown[] | null = [];
startAgentBridge(() => trades as never);
type Answer = { error?: string; total: number; rows: Record<string, unknown>[]; notListed?: number; withoutCoin?: number };

/** Exactly what an agent with READ access gets. */
const ask = async (args: Record<string, unknown>): Promise<Answer> => {
    const res = await handleAgentRequest({ id: '1', method: 'tools.call', params: { name: 'desk_state', arguments: args }, agent: 'tester', scope: 'read' });
    assert.ok(res.ok, res.ok ? '' : res.error);
    return JSON.parse((res as { result: { content: string } }).result.content);
};
const signal = (id: string, coin: string, emittedAt: number) => ({
    id, coin, direction: 'long', entry: 100, stop: 98, target: 106, emittedAt, expiresAt: emittedAt + 4 * HOUR,
    evidenceRefs: [], dataHash: 'x', provider: 'p', model: 'm', promptVersion: 't', source: 'signal', thesis: 'T'.repeat(900),
});
const gradeOne = (id: string, coin: string, emittedAt: number): void => {
    assert.ok(appendSignalEvent({ v: 1, type: 'emit', at: emittedAt, id, signal: signal(id, coin, emittedAt) } as never).ok);
    assert.ok(recordSignalResolution(id, { status: 'won', at: emittedAt + 30 * HOUR, exitAt: emittedAt + HOUR, grossR: 3, feeR: 0.1, outcomeR: 2.9, usedBarTimes: [], path: 'bar', ambiguous: false } as never).ok);
};

describe('desk_state', () => {
    beforeEach(() => { trades = []; __clearSessionPlansForTests(); localStorage.clear(); __clearSignalLedgerForTests(); __clearRiskChangesForTests(); watches.__resetForTests(); levels.__resetForTests(); });

    it('the map counts every section, and names only tools a read-only agent has', async () => {
        const map = await deskState({}) as { sections: { section: string; count: unknown }[]; elsewhere: Record<string, string> };
        assert.deepEqual(map.sections.map(s => s.section), [...DESK_STATE_SECTIONS]);
        assert.deepEqual(map.sections.filter(s => typeof s.count !== 'number'), []);
        const readable = new Set(bridgeToolNames('read', DESK_TOOL_DEFINITIONS.map(d => d.function.name)));
        const named = Object.values(map.elsewhere).flatMap(v => v.split(', '));
        assert.deepEqual(named.filter(n => !readable.has(n)), []);
        const schema = DESK_TOOL_DEFINITIONS.find(d => d.function.name === 'desk_state')?.function.parameters.properties.section as { enum: string[] };
        assert.deepEqual(schema.enum, [...DESK_STATE_SECTIONS]);
    });

    it('an agent sees alerts, graded and refused signals, waiting proposals and activity', async () => {
        const now = Date.now();
        watches.arm({ kind: 'price', id: 'w1', symbol: 'BTCUSDT', condition: 'above', price: 99_000, note: 'breakout', createdAt: now, expiresAt: now + HOUR });
        gradeOne('s1', 'ETHUSDT', now - 48 * HOUR);
        const refusal = { ...signal('r1', 'SOLUSDT', now - HOUR), rule: 'cooldown', reason: 'three losses' };
        assert.ok(appendSignalEvent({ v: 1, type: 'refuse', at: now, id: 'r1', refusal } as never).ok);
        const risk = proposeRiskChange({ target: 'riskPercent', value: 0.5, reason: 'smaller while learning' });
        assert.ok(risk.ok, JSON.stringify(risk));
        await appendAutonomyRecord({ subsystem: 'agent', summary: 'tester wrote a note' });

        const alert = (await ask({ section: 'alerts' })).rows[0];
        assert.deepEqual([alert.coin, alert.condition, alert.price, alert.note], ['BTCUSDT', 'above', 99_000, 'breakout']);
        const graded = (await ask({ section: 'graded_signals', coin: 'eth' })).rows[0];
        assert.deepEqual([graded.id, graded.result, graded.outcomeR], ['s1', 'won', 2.9]);
        assert.ok(String(graded.endedAt) < String(graded.gradedAt), 'when it ended and when it was graded are both told');
        assert.equal((await ask({ section: 'graded_signals', coin: 'BTC' })).total, 0);
        assert.equal((await ask({ section: 'refused_signals' })).rows[0].rule, 'cooldown');
        assert.match(JSON.stringify((await ask({ section: 'waiting' })).rows), /risk change.*smaller while learning/);
        assert.match(JSON.stringify((await ask({ section: 'activity' })).rows), /tester wrote a note/);
        assert.equal((await ask({ section: 'chats' })).rows.filter(r => r.onScreen).length, 1);
    });

    it('an armed plan is told with its levels, and which of them price has already hit', async () => {
        const now = Date.now();
        levels.arm({ planId: 'p1', symbol: 'BTCUSDT', direction: 'Long', entry: 100, stopLoss: 95, takeProfits: [110], interval: '1h', validUntil: now + HOUR }, 101);
        const before = (await ask({ section: 'plans' })).rows[0];
        assert.deepEqual([before.coin, before.planId, before.entry, before.stopLoss, before.takeProfits, before.alreadyHit], ['BTCUSDT', 'p1', 100, 95, [110], []]);
        levels.tick('BTCUSDT', 99.5);
        const hit = (await ask({ section: 'plans', coin: 'btc' })).rows[0].alreadyHit as string[];
        assert.ok(hit.length === 1 && /entry/i.test(hit[0]), JSON.stringify(hit));
    });

    it('a long section still arrives whole as JSON and says how many rows are missing', async () => {
        const now = Date.now();
        for (let i = 0; i < 60; i += 1) gradeOne(`s${i}`, 'ETHUSDT', now - (100 + i) * HOUR);
        const res = await ask({ section: 'graded_signals', limit: 50 });
        assert.equal(res.total, 60);
        assert.ok(res.rows.length > 5);
        assert.equal(res.rows.length + (res.notListed ?? 0), 60);
    });

    it('no section gives away a key, and a wrong section says which exist', async () => {
        localStorage.setItem('provider_configs_v1', JSON.stringify([{ id: 'p', name: 'x', apiKey: 'sk-SECRET-1' }]));
        for (const section of ['', ...DESK_STATE_SECTIONS]) {
            const text = JSON.stringify(await ask(section ? { section } : {}));
            assert.doesNotMatch(text, /sk-SECRET|apiKey/i, section);
        }
        assert.match((await ask({ section: 'constructor' })).error ?? '', /no section.*alerts/);
    });

    it('says a store cannot be read instead of calling it empty, and waits for the profile', async () => {
        localStorage.setItem(`signal_ledger_v1:${getActiveUsername()}`, '{broken');
        const map = await deskState({}) as { sections: { section: string; count: unknown }[] };
        const count = (name: string) => map.sections.find(s => s.section === name)?.count;
        assert.deepEqual([count('graded_signals'), count('refused_signals'), count('scans')], ['could not be read', 'could not be read', 0]);
        assert.match((await ask({ section: 'graded_signals' })).error ?? '', /could not read/);
        trades = null;
        const early = await handleAgentRequest({ id: '1', method: 'tools.call', params: { name: 'desk_state', arguments: {} }, agent: 'tester', scope: 'read' });
        assert.match(early.ok ? '' : early.error ?? '', /has not loaded yet/);
    });

    it('no section with a broken store reads as empty', async () => {
        const user = getActiveUsername();
        for (const key of deskStateKeys(user)) {
            localStorage.clear();
            localStorage.setItem(key, '{broken');
            const map = await deskState({}) as { sections: { section: string; count: unknown }[] };
            assert.ok(map.sections.some(s => s.count === 'could not be read'), key);
        }
    });

    it('every storage key it checks belongs to the store it reads', () => {
        const root = new URL('../src/services/', import.meta.url);
        const owners = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts') && !/deskState|ExportService/.test(f))
            .map(f => fs.readFileSync(new URL(f.replaceAll('\\', '/'), root), 'utf8')).join('\n');
        const names = deskStateKeys('').map(k => k.replace(/[:_]$/, ''));
        assert.ok(names.length >= 16, `${names.length}`);
        assert.deepEqual(deskStateKeys('zed').filter(k => !k.includes('zed')), ['desk_tools_forged_v1'], 'one user never reads another');
        assert.deepEqual(names.filter(n => !new RegExp(`['\`]${n}(['_:])`).test(owners)), []);
    });

    it('settings tell the limits in force, whole, even when the trader never set them', async () => {
        const long = 'Never add to a loser. '.repeat(40);
        localStorage.setItem('harness_settings_v1', JSON.stringify({ riskConstitution: long }));
        const rows = (await ask({ section: 'settings' })).rows;
        const value = (name: string) => rows.find(r => r.setting === name)?.value;
        assert.deepEqual(['guardDailyLossPct', 'guardMaxTradesPerDay', 'guardStreakPause', 'guardPostLossCooldownMin'].map(value), [2, 2, 2, 240]);
        assert.equal(typeof value('autonomyMode'), 'string');
        assert.deepEqual(rows.filter(r => r.value === undefined), []);
    });

    it("the trader's own rules are listed, and a rule past its time reads as expired", async () => {
        const now = Date.now();
        const rule = (id: string, expiresAtMs: number) => ({
            id, title: id, when: 'after a loss', action: 'wait 4 hours', direction: 'tighten', patternKey: id, tradeIds: [], quadrant: 'x', knowableAtEntry: [],
            confirmedAtMs: now - 9 * DAY, confirmedTradeCount: 0, ttlDays: 30, ttlTrades: 50, expiresAtMs, status: 'active',
        });
        localStorage.setItem(`active_trading_rules_v1_${getActiveUsername()}`, JSON.stringify([rule('live', now + DAY), rule('old', now - DAY)]));
        const before = localStorage.getItem(`active_trading_rules_v1_${getActiveUsername()}`);
        const rows = (await ask({ section: 'rules' })).rows;
        assert.deepEqual(rows.map(r => [r.id, r.status, r.action]), [['live', 'active', 'wait 4 hours'], ['old', 'expired', 'wait 4 hours']]);
        assert.equal(localStorage.getItem(`active_trading_rules_v1_${getActiveUsername()}`), before, 'reading changes nothing');
    });

    it('a coin finds a session plan by its pairs, for any day and spelling, and tells of rows with no coin', async () => {
        const plan = proposeSessionPlan({
            dateKey: new Date(Date.now() + DAY).toISOString().slice(0, 10), focusPairs: ['BTC-USDT-SWAP'], sessionBias: 'Long',
            invalidations: ['BTC loses 90k'], maxTrades: 2, maxLossR: 2, reason: 'trend day',
        } as never);
        assert.ok(plan.ok, JSON.stringify(plan));
        assert.ok(proposeRiskChange({ target: 'riskPercent', value: 0.5, reason: 'smaller' }).ok);
        for (const coin of ['BTC', 'BTC-USDT-SWAP', 'BTCUSDT.P', 'btc/usdt:usdt', 'BINANCE:BTCUSDT', 'BTCUSDT_PERP', 'BTC-USD-PERP']) {
            const res = await ask({ section: 'waiting', coin });
            assert.deepEqual([res.rows.map(r => r.kind), res.withoutCoin], [['session plan'], 1], coin);
        }
        assert.deepEqual(['PERP', 'PERPUSDT', 'ETH'].map(askedCoin), ['PERP', 'PERP', 'ETH']);
        const open = { signal: { ...signal('o', 'BTCUSDT', Date.now()) }, status: 'open' };
        assert.equal(openSignalsReport([open] as never, { coin: 'BTC-USDT-SWAP' }).open, 1);
    });

    it('a private or deleted note is not named by the activity log', async () => {
        appendAutonomyRecord({ subsystem: 'memory', summary: 'Maintenance pruned "divorce-costs": stale', undo: { kind: 'memory-restore', entry: { slug: 'divorce-costs', description: 'd', kind: 'fact', body: 'b' } } });
        const text = JSON.stringify((await ask({ section: 'activity' })).rows);
        assert.doesNotMatch(text, /divorce/);
        assert.match(text, /note/);
    });

    it('a correction waiting on a private note does not name it, and on another note does', async () => {
        const { initMemoryFiles } = await import('../src/services/learning/notebook/loadNotebook');
        const { getMemoryFiles } = await import('../src/services/learning/notebook/notebookState');
        const facts = await import('../src/services/learning/facts/writeFacts');
        localStorage.setItem('harness_settings_v1', JSON.stringify({ sensitiveMemoryEnabled: true }));
        await initMemoryFiles(getActiveUsername());
        for (const [slug, sensitive] of [['divorce-costs', true], ['likes-retests', false]] as const) {
            facts.rememberProfileMemory({ slug, kind: 'user', description: slug, body: 'text', sensitive });
        }
        const saved = () => getMemoryFiles().files.filter(f => /^(divorce-costs|likes-retests)\.md$/.test(f.name));
        for (let i = 0; i < 80 && saved().length < 2; i += 1) await new Promise(res => setTimeout(res, 25)); // the write is queued
        const all = saved();
        const amend = (name: string) => {
            const file = all.find(f => f.name === `${name}.md`);
            assert.ok(file, `${name} is saved`);
            return { id: `amend-${file.id}`, fileId: file.id, fileName: file.name, kind: 'edit', proposedContent: 'x', reason: 'divorce', proposedBy: 'm', status: 'pending', createdAt: new Date().toISOString() };
        };
        localStorage.setItem(`memory_amendments_v1:${getActiveUsername()}`, JSON.stringify([amend('divorce-costs'), amend('likes-retests')]));
        const text = JSON.stringify((await ask({ section: 'waiting' })).rows.map(r => r.note));
        assert.equal(text, JSON.stringify(['a private or deleted note', 'likes-retests.md']));
        assert.doesNotMatch(JSON.stringify(await ask({ section: 'waiting' })), /divorce/);
    });
});
