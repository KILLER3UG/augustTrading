/**
 * The agent bridge end to end: the scope filter and request parsing (core),
 * the renderer handler on the REAL desk executor, the shared client, and the
 * MCP server speaking stdio. The desktop endpoint itself (token, Origin, Host,
 * readiness, native-client install) is tested in Rust: crates/august-runtime.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { installStorageShim, installWindowShim } from './helpers/testEnvironment';
import { resolveFreshNativeBinary } from './helpers/nativeBinary';

installStorageShim();
installWindowShim();

const core = await import('../src/services/infrastructure/agentBridgeCore');
const svc = await import('../src/services/infrastructure/agentBridgeService');
const desk = await import('../src/services/analysis/DeskToolsService');
const ledger = await import('../src/services/trade/autonomyLedger');
const chartSink = await import('../src/services/infrastructure/agentChartSink');
const signals = await import('../src/services/signals/signalTrackRecord');
const { emitSignal } = await import('../src/services/signals/emitSignal');

const ALL = desk.DESK_TOOL_DEFINITIONS.map(d => d.function.name);
const req = (method: string, params: Record<string, unknown> = {}, scope: 'read' | 'full' = 'full') => ({ id: `r-${Math.random()}`, method, params, agent: 'test-agent', scope });

test('scope: read only looks; full writes; the screen-bound and dev tools are never exposed', () => {
    const read = new Set(core.bridgeToolNames('read', ALL));
    const full = new Set(core.bridgeToolNames('full', ALL));
    for (const n of ['get_price_snapshot', 'trade_math', 'recall', 'skill_index', 'get_trade_log']) assert.ok(read.has(n), `read should have ${n}`);
    for (const n of ['emit_signal', 'standing_trigger', 'background_task', 'paper_order', 'skill_manage', 'memory', 'update_trade', 'close_trade', 'forget']) {
        assert.ok(!read.has(n), `read must not have ${n}`);
        assert.ok(full.has(n), `full should have ${n}`);
    }
    for (const n of ['ask_user_input', 'suggest_next', 'load_tools', 'repo_read', 'repo_edit', 'repo_apply', 'repo_setup']) {
        assert.ok(!full.has(n) && !read.has(n), `${n} is never exposed`);
    }
    for (const n of read) assert.ok(core.READ_SCOPE_KINDS.has(core.bridgeToolKind(n)), `${n} is ${core.bridgeToolKind(n)}`);
});

test('parse: the scope comes from main, desk.ask needs full, the agent name is sanitised', () => {
    assert.equal(core.parseBridgeRequest({ id: 'a', method: 'status' }).ok, false);
    const ask = core.parseBridgeRequest({ id: 'a', method: 'desk.ask', scope: 'read' });
    assert.ok(!ask.ok && /full/.test(ask.error));
    const bad = core.parseBridgeRequest({ id: 'a', method: 'shell.exec', scope: 'full' });
    assert.ok(!bad.ok && /unknown method/.test(bad.error));
    const ok = core.parseBridgeRequest({ id: 'a', method: 'tools.call', scope: 'full', agent: 'claude<script>"x"', params: [] });
    assert.ok(ok.ok);
    if (ok.ok) {
        assert.equal(ok.req.agent, 'claudescriptx');
        assert.deepEqual(ok.req.params, {});
    }
    assert.match(core.formatAgentAsk('codex', 'plan BTC'), /^\[AGENT REQUEST — from "codex".*not the trader typing\] plan BTC/);
});

test('handler: refusals name the reason; the skill review carries across calls; writes reach the ledger', async () => {
    const status = await svc.handleAgentRequest(req('status', {}, 'read'));
    assert.ok(status.ok);
    assert.equal((status as { result: { placesOrders: boolean } }).result.placesOrders, false);

    const listed = await svc.handleAgentRequest(req('tools.list', {}, 'read'));
    assert.ok(listed.ok);
    const tools = (listed as { result: { tools: Array<{ name: string; kind: string; parameters: unknown }> } }).result.tools;
    assert.ok(tools.length > 20);
    assert.ok(tools.every(t => t.kind !== 'write' && t.kind !== 'present' && t.parameters));

    const sig = await svc.handleAgentRequest(req('tools.call', { name: 'emit_signal', arguments: {} }, 'read'));
    assert.ok(!sig.ok && /"full"/.test(sig.error));
    const chartRead = await svc.handleAgentRequest(req('tools.call', { name: 'draw_on_chart', arguments: {} }, 'read'));
    assert.ok(!chartRead.ok && /"read"/.test(chartRead.error), 'drawing needs full');
    const chart = await svc.handleAgentRequest(req('tools.call', { name: 'present_trade', arguments: {}, session: 'no-evidence' }));
    assert.ok(chart.ok && (chart as { result: { held?: boolean } }).result.held, 'a plan card without evidence is HELD');

    await ledger.__resetAutonomyLedgerForTests();
    const session = `s-${Date.now()}`;
    const blind = await svc.handleAgentRequest(req('tools.call', { name: 'skill_manage', arguments: { action: 'create', name: 'x' }, session }));
    assert.ok(blind.ok);
    assert.match((blind as { result: { content: string } }).result.content, /skill_index/);
    const index = await svc.handleAgentRequest(req('tools.call', { name: 'skill_index', arguments: {}, session }));
    assert.ok(index.ok && (index as { result: { ok: boolean } }).result.ok);
    const after = await svc.handleAgentRequest(req('tools.call', { name: 'skill_manage', arguments: { action: 'create', name: 'x' }, session }));
    assert.doesNotMatch((after as { result: { content: string } }).result.content, /review the whole library in an earlier round/);

    await new Promise(r => setTimeout(r, 50));
    const recs = await ledger.listAutonomyRecords();
    assert.ok(recs.some(r => r.subsystem === 'agent' && /test-agent (ran|tried) skill_manage/.test(r.summary)), 'agent writes are on the ledger');
});

test('evidence hold: an agent commit is HELD until its session ran trade_math and a base rate', () => {
    assert.equal(core.agentEvidenceHold('get_price_snapshot', new Set()), null, 'only commits are held');
    const none = core.agentEvidenceHold('emit_signal', new Set());
    assert.match(none ?? '', /HELD — emit_signal was NOT executed.*trade_math.*setup_replay/);
    assert.match(core.agentEvidenceHold('emit_signal', new Set(['trade_math'])) ?? '', /base rate/);
    assert.doesNotMatch(core.agentEvidenceHold('emit_signal', new Set(['trade_math'])) ?? '', /trade math/);
    assert.equal(core.agentEvidenceHold('emit_signal', new Set(['trade_math', 'setup_replay'])), null);
    assert.equal(core.agentEvidenceHold('present_trade', new Set(['trade_math', 'setup_base_rate'])), null);
});

test('chart tools: full scope only, routed to the desk panel sink, never erasing the trader\'s shapes', async () => {
    assert.deepEqual(core.agentChartToolNames('read'), []);
    assert.ok(core.agentChartToolNames('full').includes('draw_on_chart'));
    const listed = await svc.handleAgentRequest(req('tools.list', {}, 'full'));
    const names = (listed as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
    assert.ok(names.includes('draw_on_chart') && names.includes('watch_price'), 'full lists the chart tools');
    assert.equal(new Set(names).size, names.length, 'no tool listed twice');

    const noSink = await svc.handleAgentRequest(req('tools.call', { name: 'draw_on_chart', arguments: { kind: 'hline', prices: [100] } }));
    assert.ok(!noSink.ok && /desk open in August/.test(noSink.error), 'no panel mounted says so');

    const calls: Array<{ name: string; agent: string }> = [];
    const unregister = chartSink.setAgentChartSink({
        run: async (call, agent) => { calls.push({ name: call.name, agent }); return { toolCallId: call.id, name: call.name, ok: true, content: 'drawn' }; },
        symbol: 'BTCUSDT', interval: '1h',
    });
    try {
        const drawn = await svc.handleAgentRequest(req('tools.call', { name: 'draw_on_chart', arguments: { kind: 'trend', prices: [100, 110] } }));
        assert.ok(drawn.ok && (drawn as { result: { content: string } }).result.content === 'drawn');
        assert.deepEqual(calls, [{ name: 'draw_on_chart', agent: 'test-agent' }]);
        const wipe = await svc.handleAgentRequest(req('tools.call', { name: 'clear_chart_drawings', arguments: { scope: 'all' } }));
        assert.ok(!wipe.ok && /trader's own drawings/.test(wipe.error));
        assert.equal(calls.length, 1, 'the refused wipe never reached the chart');
    } finally {
        unregister();
    }
    assert.equal(chartSink.getAgentChartSink(), null);
});

test('what August can do in its own turn, an agent can do: every tool is offered or excluded by name', async () => {
    const { CHART_ACTION_TOOL_DEFS } = await import('../src/services/analysis/deskTools/toolSchemas/chartToolSchemas');
    const listed = await svc.handleAgentRequest(req('tools.list'));
    const offered = new Set((listed as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name));
    const missing = [...ALL, ...CHART_ACTION_TOOL_DEFS.map(d => d.function.name)].filter(n => !offered.has(n) && !core.BRIDGE_EXCLUDED_TOOLS.has(n));
    assert.deepEqual(missing, [], 'a new tool is offered to agents, or excluded with its reason in agentBridgeCore');
    const status = await svc.handleAgentRequest(req('status'));
    assert.equal((status as { result: { tools: number } }).result.tools, offered.size, 'status counts what is offered');
});

test('proposals: an agent\'s proposal goes through the panel, where its card is drawn for the trader', async () => {
    const setting = { name: 'propose_self_change', arguments: { kind: 'setting', target: 'x' } };
    const closed = await svc.handleAgentRequest(req('tools.call', { name: 'propose_risk_change', arguments: {} }));
    assert.ok(!closed.ok && /desk open in August/.test(closed.error), 'without the desk no card can be drawn, so nothing is proposed');
    const ran: string[] = [];
    const unregister = chartSink.setAgentChartSink({
        run: async (call) => { ran.push(call.name); return { toolCallId: call.id, name: call.name, ok: true, content: 'card' }; },
        symbol: 'BTCUSDT', interval: '1h',
    });
    svc.startAgentBridge(() => []);
    try {
        for (const name of core.AGENT_CARD_TOOLS) await svc.handleAgentRequest(req('tools.call', { name, arguments: {} }));
        await svc.handleAgentRequest(req('tools.call', setting));
        assert.deepEqual(ran, [...core.AGENT_CARD_TOOLS, 'propose_self_change']);
        await svc.handleAgentRequest(req('tools.call', { name: 'propose_self_change', arguments: { kind: 'skill' } }));
        const read = await svc.handleAgentRequest(req('tools.call', { name: 'propose_risk_change', arguments: {} }, 'read'));
        assert.ok(!read.ok, 'read access proposes nothing');
        assert.equal(ran.length, core.AGENT_CARD_TOOLS.length + 1);
    } finally { unregister(); }
});

test('chart view: an agent changes the timeframe and studies, declines a trade, and sees the chart', async () => {
    const chatStore = await import('../src/services/trade/chatStore');
    const sid = chatStore.addSession({ kind: 'solo', symbol: 'BTCUSDT', interval: '1h' });
    type Result = { ok: boolean; content: string; image?: { mimeType: string; data: string } };
    const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
        const res = await svc.handleAgentRequest(req('tools.call', { name, arguments: args }));
        assert.ok(res.ok, res.ok ? '' : res.error);
        return (res as { result: Result }).result;
    };
    assert.equal((await call('set_chart_timeframe', { interval: '4h' })).ok, true);
    assert.equal(chatStore.getSnapshot().sessions.find(s => s.id === sid)?.interval, '4h');
    const study = await call('toggle_chart_study', { id: 'nope', enabled: true });
    assert.match(study.content, /not a study this chart can draw/);
    const declined = await call('decline_trade', { symbol: 'BTCUSDT', reason: 'no base rate' });
    assert.doesNotMatch(declined.content, /not available/);

    const unregister = chartSink.setAgentChartSink({
        run: async (c) => ({ toolCallId: c.id, name: c.name, ok: true, content: 'captured', imagePart: { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } } }),
        symbol: 'BTCUSDT', interval: '4h',
    });
    try {
        assert.deepEqual((await call('inspect_chart_image', {})).image, { mimeType: 'image/png', data: 'QUJD' });
    } finally { unregister(); }
});

test('track record: rows group by harness, older rows count as the desk, an empty ledger is unproven', async () => {
    const empty = await desk.executeDeskTool({ id: 't1', name: 'signal_track_record', arguments: {} }, { allowedTools: 'all' });
    assert.ok(empty.ok);
    assert.match(empty.content, /unproven/);
    assert.equal(signals.harnessOf({ signal: {} }), 'desk');
    assert.equal(signals.harnessOf({ signal: { harness: 'agent:codex' } }), 'agent:codex');
});

test('every desk tool the native client asks for by name is one the app offers', () => {
    const source = fs.readFileSync(path.join('crates', 'august-cli', 'src', 'workflows.rs'), 'utf8').split('#[cfg(test)]')[0];
    const asked = [...source.matchAll(/"([a-z_]+)"(?:\.to_owned\(\))?,\s*(?:(?:None|label(?:\.clone\(\))?),\s*)?(?:json!|args\b)/g)].map(m => m[1]);
    assert.ok(asked.includes('signal_track_record') && asked.includes('setup_replay') && asked.length >= 8, `read ${asked.join(', ')}`);
    const offered = new Set(core.bridgeToolNames('read', ALL));
    assert.deepEqual(asked.filter(name => !offered.has(name)), []);
});

test('every desk tool that reads the journal waits for it to be loaded', () => {
    const dir = new URL('../src/services/analysis/deskTools/', import.meta.url);
    const files = fs.readdirSync(new URL('handlers/', dir), { recursive: true, encoding: 'utf8' })
        .filter(f => f.endsWith('.ts')).map(f => `handlers/${f.replaceAll('\\', '/')}`);
    const readers = new Set<string>();
    for (const file of files) {
        let labels: string[] = [];
        let open = false; // a label without a body falls through to the next one
        for (const line of fs.readFileSync(new URL(file, dir), 'utf8').split(/\r?\n/)) {
            const method = /^ {4}async ([a-z_]+)\(/.exec(line);
            if (method) {
                labels = [method[1]];
                open = false;
            } else if (/^\s*case '/.test(line)) {
                const names = [...line.matchAll(/case '([a-z_]+)':/g)].map(m => m[1]);
                labels = open ? [...labels, ...names] : names;
                open = /:\s*$/.test(line);
            } else if (line.trim()) open = false;
            if (line.includes('context.trades')) labels.forEach(n => readers.add(n));
        }
    }
    assert.ok(readers.size >= 12, `found ${readers.size}`);
    assert.deepEqual([...readers].filter(n => !svc.JOURNAL_TOOLS.has(n)), []);
});

test('logged trades: an agent reads the journal the trader sees, as it is now', async () => {
    let trades: unknown[] | null = null;
    svc.startAgentBridge(() => trades as never);
    const early = await svc.handleAgentRequest(req('tools.call', { name: 'risk_state', arguments: {} }, 'read'));
    assert.match(early.ok ? '' : early.error ?? '', /has not loaded yet/, 'a journal still loading is not an empty one');
    trades = [];
    const log = async () => {
        const res = await svc.handleAgentRequest(req('tools.call', { name: 'get_trade_log', arguments: {} }, 'read'));
        assert.ok(res.ok, res.ok ? '' : res.error);
        return JSON.parse((res as { result: { content: string } }).result.content);
    };
    assert.equal((await log()).returned, 0);
    trades = [{ id: 't-1', timestamp: new Date().toISOString(), outcome: 'LOSS', pnlPercent: -2, analysis: { coinName: 'BTCUSDT', direction: 'Long' } }];
    const now = await log();
    assert.equal(now.returned, 1);
    assert.match(JSON.stringify(now.rows), /BTCUSDT/);
});

test('open signals: an agent with read access sees each open call and its levels, not the settled ones', async () => {
    const { __clearSignalLedgerForTests, readSignals, recordSignalResolution } = await import('../src/services/signals/signalLedger');
    __clearSignalLedgerForTests();
    const list = async (args: Record<string, unknown> = {}) => {
        const res = await svc.handleAgentRequest(req('tools.call', { name: 'signal_list', arguments: args }, 'read'));
        assert.ok(res.ok, res.ok ? '' : res.error);
        return JSON.parse((res as { result: { content: string } }).result.content);
    };
    assert.deepEqual([(await list()).open, (await list()).signals], [0, []]);

    const base = { direction: 'Long', entry: 100, stop: 98, target: 106, expiresInMinutes: 60, thesis: 'Reclaim of the shelf.', evidence: ['get_key_levels'] };
    const eth = emitSignal({ ...base, coin: 'ETHUSDT', trigger: '15m close above 100' }, { defaultSymbol: 'ETHUSDT', harness: 'agent:codex' });
    const sol = emitSignal({ ...base, coin: 'SOLUSDT' }, { defaultSymbol: 'SOLUSDT' });
    assert.ok(eth.ok && sol.ok);
    if (!eth.ok || !sol.ok) return;

    const both = await list();
    assert.equal(both.open, 2);
    const row = both.signals.find((r: { coin: string }) => r.coin === 'ETHUSDT');
    assert.deepEqual([row.id, row.direction, row.entry, row.stop, row.target, row.trigger, row.harness, row.pastExpiry],
        [eth.signal.id, eth.signal.direction, 100, 98, 106, '15m close above 100', 'agent:codex', false]);
    assert.equal(row.expiresAt, new Date(eth.signal.expiresAt).toISOString());
    for (const coin of ['sol', 'SOLUSDT', 'SOL-USDT', 'SOL/USDT']) {
        assert.deepEqual((await list({ coin })).signals.map((r: { coin: string }) => r.coin), ['SOLUSDT'], coin);
    }
    assert.deepEqual((await list({ harness: 'agent:codex' })).signals.map((r: { coin: string }) => r.coin), ['ETHUSDT']);

    recordSignalResolution(sol.signal.id, {
        status: 'lost', at: Date.now(), grossR: -1, feeR: 0, outcomeR: -1, usedBarTimes: [], path: 'bar', ambiguous: false, crossCheck: 'unavailable', primarySource: 'okx',
    });
    assert.equal(readSignals().length, 2);
    assert.deepEqual((await list()).signals.map((r: { coin: string }) => r.coin), ['ETHUSDT']);

    // A long list still arrives as signals: the newest that fit, and a count of the rest.
    for (let i = 0; i < 40; i += 1) {
        const more = emitSignal({ ...base, coin: `C${i}USDT`, trigger: 't'.repeat(158), thesis: 'x'.repeat(600) }, { defaultSymbol: `C${i}USDT` });
        assert.ok(more.ok, more.ok ? '' : more.error);
    }
    const long = await list();
    assert.equal(long.open, 41);
    assert.ok(long.signals.length >= 12, `only ${long.signals.length} listed`);
    assert.equal(long.signals.length + long.olderNotListed, 41);
    assert.match(long.note, /not listed: ask again with a coin/);
    __clearSignalLedgerForTests();
});

/** Main's module with fake IPC, wired to the real renderer handler. */
/**
 * A stand-in for the desktop endpoint (crates/august-runtime/src/agent_bridge.rs),
 * with its wire contract: POST /rpc, a bearer token from agent-bridge.json, the
 * scope re-read from that file on every request, and the renderer's
 * `handleAgentRequest` answering. The endpoint's own token, Origin, Host and
 * readiness checks are tested in Rust; this test proves the agent-side clients
 * and the renderer handler end to end.
 */
const standInBridge = async (dir: string) => {
    const configPath = path.join(dir, 'agent-bridge.json');
    const token = 'a'.repeat(64);
    const server = http.createServer((req, res) => {
        const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.headers.authorization !== `Bearer ${token}`) return send(401, { ok: false, error: 'bad or missing token' });
        let text = '';
        req.on('data', (c) => { text += c; });
        req.on('end', () => {
            const live = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (!live.enabled) return send(403, { ok: false, error: 'Agent access is off in August' });
            const body = JSON.parse(text || '{}');
            const request = { id: `r-${Math.random()}`, method: String(body.method ?? ''), params: body.params ?? {}, agent: String(req.headers['x-august-agent'] ?? ''), scope: live.scope };
            void svc.handleAgentRequest(request).then((out) => {
                const rest: Record<string, unknown> = { ...(out as object) };
                delete rest.id;
                send(200, rest);
            });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}/rpc`;
    const write = (enabled: boolean, scope: 'read' | 'full') => fs.writeFileSync(configPath, JSON.stringify({ enabled, scope, port, url, token: enabled ? token : null }));
    return { configPath, write, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

test('clients: native august-cli and august-mcp reach the desk through the config file; scope applies per request', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'august-bridge-'));
    const bridge = await standInBridge(dir);
    t.after(async () => { await bridge.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    bridge.write(true, 'full');
    assert.equal(svc.mcpCommand('C:\\Users\\x\\August Trading\\agent\\august-mcp.exe'), '"C:/Users/x/August Trading/agent/august-mcp.exe"');

    const cliBin = resolveFreshNativeBinary('august-cli');
    const mcpBin = resolveFreshNativeBinary('august-mcp');
    const runCli = (extraArgs: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve) => {
            const child = spawn(cliBin.cmd, [...cliBin.args, ...extraArgs], {
                env: { ...process.env, AUGUST_BRIDGE_CONFIG: bridge.configPath },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', d => { stdout += String(d); });
            child.stderr.on('data', d => { stderr += String(d); });
            child.on('close', code => resolve({ code, stdout, stderr }));
        });

    const fullStatus = await runCli(['status']);
    assert.equal(fullStatus.code, 0, fullStatus.stderr);
    assert.equal(JSON.parse(fullStatus.stdout).scope, 'full');

    // Downgrade: the next request carries the new scope, no restart needed by the agent.
    bridge.write(true, 'read');
    const readStatus = await runCli(['status']);
    assert.equal(readStatus.code, 0, readStatus.stderr);
    assert.equal(JSON.parse(readStatus.stdout).scope, 'read');
    const refusedAsk = await runCli(['ask', 'hi']);
    assert.notEqual(refusedAsk.code, 0);
    assert.match(`${refusedAsk.stdout}\n${refusedAsk.stderr}`, /full/);

    // `signals` is two desk calls, and read access is enough for both.
    const emitted = emitSignal({
        coin: 'ETHUSDT', direction: 'Long', entry: 100, stop: 98, target: 106, expiresInMinutes: 60, thesis: 'Reclaim of the shelf.', evidence: ['get_key_levels'],
    }, { defaultSymbol: 'ETHUSDT' });
    assert.ok(emitted.ok);
    const openCalls = (steps: Array<{ name: string; ok: boolean; result: { content: string } }>) => {
        assert.deepEqual(steps.map(x => [x.name, x.ok]), [['signal_list', true], ['signal_track_record', true]]);
        return JSON.parse(steps[0].result.content).signals.map((x: { coin: string }) => x.coin);
    };
    const asked = await runCli(['signals', '--json']);
    assert.equal(asked.code, 0, asked.stdout + asked.stderr);
    assert.deepEqual(openCalls(JSON.parse(asked.stdout).signals), ['ETHUSDT']);

    const mcp = spawn(mcpBin.cmd, mcpBin.args, {
        env: { ...process.env, AUGUST_BRIDGE_CONFIG: bridge.configPath },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { mcp.kill(); });
    const replies = new Map<number, { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean; protocolVersion?: string } }>();
    let buf = '';
    mcp.stdout.on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1); replies.set(m.id, m); }
    });
    const rpc = async (id: number, method: string, params: unknown = {}) => {
        mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        for (let i = 0; i < 400 && !replies.has(id); i += 1) await new Promise(r => setTimeout(r, 25));
        return replies.get(id)!;
    };
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-mcp', version: '0' } });
    assert.equal(init.result?.protocolVersion, '2025-06-18');
    const list = await rpc(2, 'tools/list');
    const names = (list.result?.tools ?? []).map(x => x.name);
    assert.ok(names.includes('august_ask') && names.includes('get_price_snapshot') && !names.includes('emit_signal'), 'read scope reaches the MCP list');
    const call = await rpc(3, 'tools/call', { name: 'emit_signal', arguments: {} });
    assert.equal(call.result?.isError, true);
    assert.match(call.result?.content?.[0]?.text ?? '', /"full"/);

    const mcpSignals = await rpc(4, 'tools/call', { name: 'august_signals', arguments: {} });
    assert.equal(mcpSignals.result?.isError, false);
    assert.deepEqual(openCalls(JSON.parse(mcpSignals.result?.content?.[0]?.text ?? '{}').signals), ['ETHUSDT']);

    // Off: the file says so and the client reports it.
    bridge.write(false, 'read');
    const offStatus = await runCli(['status']);
    assert.notEqual(offStatus.code, 0);
    assert.match(`${offStatus.stdout}\n${offStatus.stderr}`, /off/);
});
