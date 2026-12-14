/**
 * The agent bridge end to end: the scope filter and request parsing (core),
 * the renderer handler on the REAL desk executor, main's loopback endpoint
 * (token, Origin, Host, readiness), the shared client, and the MCP server
 * speaking stdio — with no Electron: main's module takes its IPC as deps.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

const core = await import('../src/services/infrastructure/agentBridgeCore');
const svc = await import('../src/services/infrastructure/agentBridgeService');
const desk = await import('../src/services/analysis/DeskToolsService');
const ledger = await import('../src/services/trade/autonomyLedger');
const require = createRequire(import.meta.url);
const { createAgentBridge } = require('../electron/agentBridge.cjs') as { createAgentBridge: (deps: unknown) => { start: () => Promise<void>; stop: () => Promise<void>; configPath: string } };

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
    const chart = await svc.handleAgentRequest(req('tools.call', { name: 'present_trade', arguments: {} }));
    assert.ok(!chart.ok && /desk\.ask/.test(chart.error));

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

/** Main's module with fake IPC, wired to the real renderer handler. */
const harness = (dir: string, nativeClientDir: string | null = null) => {
    const listeners = new Map<string, (event: unknown, payload?: unknown) => void>();
    const handles = new Map<string, (event: unknown, ...a: unknown[]) => unknown>();
    const contents = {
        isDestroyed: () => false,
        send: (_ch: string, request: unknown) => {
            void svc.handleAgentRequest(request).then(res => listeners.get('agent-bridge:response')?.({ sender: contents }, res));
        },
    };
    const win = { isDestroyed: () => false, webContents: contents };
    const bridge = createAgentBridge({
        userDataDir: dir,
        getWindow: () => win,
        ipcMain: { on: (ch: string, fn: (e: unknown, p?: unknown) => void) => { listeners.set(ch, fn); } },
        trustedHandle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => { handles.set(ch, fn); },
        isTrustedSenderFrame: () => true,
        nativeClientDir,
    });
    return {
        bridge,
        configure: (o: unknown) => handles.get('agent-bridge:configure')!({}, o) as Promise<{ listening: boolean; url: string; scope: string }>,
        ready: () => listeners.get('agent-bridge:ready')!({ sender: contents }),
    };
};

const post = (url: string, headers: Record<string, string>, body: unknown) => new Promise<{ status: number; body: { ok: boolean; error?: string; result?: unknown } }>((resolve, reject) => {
    const u = new URL(url);
    const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
        let t = '';
        res.on('data', c => { t += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t) }));
    });
    r.on('error', reject);
    r.end(JSON.stringify(body));
});

test('endpoint: token, Origin and Host are checked; nothing answers before the renderer is ready; off means off', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'august-bridge-'));
    fs.writeFileSync(path.join(dir, 'agent-bridge.json'), JSON.stringify({ enabled: false, scope: 'read', port: 48100 + Math.floor(Math.random() * 800) }));
    const h = harness(dir);
    t.after(async () => { await h.bridge.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    await h.bridge.start();

    const st = await h.configure({ enabled: true, scope: 'full' });
    assert.ok(st.listening && st.scope === 'full');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'agent-bridge.json'), 'utf8'));
    assert.equal(cfg.url, st.url);
    assert.ok(cfg.token.length >= 64);
    const installed = (st as unknown as { mcpPath: string }).mcpPath;
    assert.ok(installed && fs.existsSync(installed), 'the MCP client is copied next to the config');
    assert.equal(svc.mcpCommand('C:\\Users\\x\\August Trading\\agent\\august-mcp.cjs'), 'node "C:/Users/x/August Trading/agent/august-mcp.cjs"');
    const auth = { Authorization: `Bearer ${cfg.token}` };

    assert.equal((await post(st.url, {}, { method: 'status' })).status, 401);
    assert.equal((await post(st.url, { Authorization: 'Bearer nope' }, { method: 'status' })).status, 401);
    assert.equal((await post(st.url, { ...auth, Origin: 'https://evil.example' }, { method: 'status' })).status, 403);
    assert.equal((await post(st.url, { ...auth, Host: 'evil.example' }, { method: 'status' })).status, 403);
    assert.equal((await post(st.url, auth, { method: 'status' })).status, 503, 'not ready yet');

    h.ready();
    const ok = await post(st.url, { ...auth, 'X-August-Agent': 'probe' }, { method: 'status' });
    assert.equal(ok.status, 200);
    assert.equal((ok.body.result as { scope: string }).scope, 'full');

    // Downgrade: the next request carries the new scope, no restart needed by the agent.
    await h.configure({ scope: 'read' });
    const cfg2 = JSON.parse(fs.readFileSync(path.join(dir, 'agent-bridge.json'), 'utf8'));
    const ask = await post(cfg2.url, { Authorization: `Bearer ${cfg2.token}` }, { method: 'desk.ask', params: { message: 'hi' } });
    assert.ok(!ask.body.ok && /full/.test(String(ask.body.error)));

    // The shared client and the MCP server find the bridge through the config file.
    process.env.AUGUST_BRIDGE_CONFIG = path.join(dir, 'agent-bridge.json');
    t.after(() => { delete process.env.AUGUST_BRIDGE_CONFIG; });
    const client = require('../electron/agentClient/augustBridgeClient.cjs') as { callBridge: (m: string, p?: unknown, o?: unknown) => Promise<{ scope: string }> };
    assert.equal((await client.callBridge('status', {}, { agent: 'client' })).scope, 'read');

    const mcp = spawn(process.execPath, [path.join('electron', 'agentClient', 'august-mcp.cjs')], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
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
        for (let i = 0; i < 200 && !replies.has(id); i += 1) await new Promise(r => setTimeout(r, 25));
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

    // Off: the file says so and the endpoint is gone.
    await h.configure({ enabled: false });
    await assert.rejects(client.callBridge('status'), /off/);
});

test('install: the shipped native clients are copied and preferred; a lone half is ignored', async (t) => {
    const exe = process.platform === 'win32' ? '.exe' : '';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'august-bridge-native-'));
    const shipped = fs.mkdtempSync(path.join(os.tmpdir(), 'august-native-src-'));
    const half = fs.mkdtempSync(path.join(os.tmpdir(), 'august-native-half-'));
    fs.writeFileSync(path.join(shipped, `august-mcp${exe}`), 'mcp-binary');
    fs.writeFileSync(path.join(shipped, `august-cli${exe}`), 'cli-binary');
    fs.writeFileSync(path.join(half, `august-mcp${exe}`), 'mcp-binary');
    fs.writeFileSync(path.join(dir, 'agent-bridge.json'), JSON.stringify({ enabled: false, scope: 'read', port: 48100 + Math.floor(Math.random() * 800) }));
    const h = harness(dir, shipped);
    t.after(async () => {
        await h.bridge.stop();
        for (const d of [dir, shipped, half]) fs.rmSync(d, { recursive: true, force: true });
    });
    await h.bridge.start();
    const st = await h.configure({ enabled: true, scope: 'read' }) as unknown as { mcpPath: string; cliPath: string };
    assert.equal(st.mcpPath, path.join(dir, 'agent', `august-mcp${exe}`));
    assert.equal(st.cliPath, path.join(dir, 'agent', `august-cli${exe}`));
    assert.equal(fs.readFileSync(st.mcpPath, 'utf8'), 'mcp-binary');
    assert.ok(fs.existsSync(path.join(dir, 'agent', 'august-mcp.cjs')), 'the Node client still ships beside it');

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'august-bridge-half-'));
    fs.writeFileSync(path.join(dir2, 'agent-bridge.json'), JSON.stringify({ enabled: false, scope: 'read', port: 48100 + Math.floor(Math.random() * 800) }));
    const h2 = harness(dir2, half);
    t.after(async () => { await h2.bridge.stop(); fs.rmSync(dir2, { recursive: true, force: true }); });
    await h2.bridge.start();
    const st2 = await h2.configure({ enabled: true, scope: 'read' }) as unknown as { mcpPath: string };
    assert.equal(st2.mcpPath, path.join(dir2, 'agent', 'august-mcp.cjs'), 'half a native pair falls back to node');
});
