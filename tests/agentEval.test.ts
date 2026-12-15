/**
 * bench:agents — the eval server only knows the past. scripts/eval-mcp.cjs is
 * driven over stdio exactly as a CLI harness drives it, against a fixture whose
 * fetcher returns bars AFTER T on every call (prices there are poisoned at
 * 1,000,000). Every request that names a later time is refused, no bar closing
 * after T reaches any tool, and the server's own fetch log never ends past T.
 * The runner's gate (scripts/agent-eval.cjs › gateVerdicts) is pinned beside it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const em = require('../scripts/eval-mcp.cjs');
const agentEval = require('../scripts/agent-eval.cjs');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STEPS: Record<string, number> = { '5m': 5 * MIN, '15m': 15 * MIN, '1h': HOUR, '4h': 4 * HOUR, '1d': DAY };
const T = Date.UTC(2026, 10, 20, 8); // a Friday, 08:00 UTC
const POISON = 1_000_000;

interface Bar { time: number; open: number; high: number; low: number; close: number; volume: number; takerBuyVolume: number }

/** 1000 bars before T on every interval, then 60h of poisoned bars after it. */
const fixture = (): Record<string, Bar[]> => Object.fromEntries(Object.entries(STEPS).map(([iv, step]) => {
    const bars: Bar[] = [];
    const first = Math.floor(T / step) * step - 1000 * step;
    for (let t = first; t < T + 60 * HOUR; t += step) {
        const after = t + step > T; // a bar that has not CLOSED by T
        const i = (t - first) / step;
        const close = after ? POISON : 100 * (1 + 0.03 * Math.sin(i / 11) + 0.01 * Math.sin(i / 3));
        bars.push({ time: t, open: close, high: close * 1.004, low: close * 0.996, close, volume: 1000, takerBuyVolume: 520 });
    }
    return [iv, bars];
}));

type RpcReply = { id: number; result?: { content?: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string }>; protocolVersion?: string }; error?: { message: string } };

test('the fixture fetcher really hands out bars after T (so the next test is not vacuous)', async () => {
    const md = em.fixtureMd(fixture());
    const rows: Bar[] = await md.fetchFuturesOHLCVFromTime('TESTUSDT', '1h', T - 10 * HOUR, T);
    assert.ok(rows.some(r => r.time >= T && r.close === POISON));
});

test('eval-mcp over stdio: nothing after T reaches the agent, and every later request is refused', { timeout: 120_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-eval-test-'));
    const fixtureFile = path.join(dir, 'fixture.json');
    const resultsFile = path.join(dir, 'results.json');
    fs.writeFileSync(fixtureFile, JSON.stringify(fixture()));
    const server = spawn(process.execPath, [
        path.join('scripts', 'eval-mcp.cjs'), '--symbol', 'TESTUSDT', '--as-of', new Date(T).toISOString(),
        '--fixture', fixtureFile, '--results', resultsFile, '--harness', 'test',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
    const replies = new Map<number, RpcReply>();
    let buf = '';
    let stderr = '';
    server.stderr.on('data', (c) => { stderr += c; });
    server.stdout.on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            // stdout is the protocol channel: every line must be JSON-RPC.
            const msg = JSON.parse(line) as RpcReply;
            replies.set(msg.id, msg);
        }
    });
    let nextId = 1;
    const rpc = async (method: string, params: unknown = {}): Promise<RpcReply> => {
        const id = nextId++;
        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        for (let i = 0; i < 2400 && !replies.has(id); i += 1) await new Promise(r => setTimeout(r, 25));
        const reply = replies.get(id);
        assert.ok(reply, `no reply to ${method} (stderr: ${stderr.slice(-400)})`);
        return reply;
    };
    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const r = await rpc('tools/call', { name, arguments: args });
        assert.equal(r.error, undefined, `${name}: ${r.error?.message}`);
        return { isError: r.result!.isError === true, text: r.result!.content![0].text };
    };
    const numbersIn = (s: string) => (s.match(/-?\d+(\.\d+)?(e[+-]?\d+)?/gi) || []).map(Number);

    assert.ok((await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } })).result?.protocolVersion);
    const listed = (await rpc('tools/list')).result!.tools!.map(x => x.name).sort();
    assert.deepEqual(listed, ['abstain', 'eval_moment', 'get_indicators', 'get_levels', 'get_tape', 'submit_signal', 'trade_math']);

    // ── every request that names a time after T is refused ──
    const late = [
        ['get_tape', { interval: '1h', bars: 5, end_time: new Date(T + HOUR).toISOString() }],
        ['get_tape', { interval: '5m', bars: 5, end_time: T + 1 }],
        ['get_tape', { interval: '1h', bars: 5, as_of: new Date(T + DAY).toISOString() }],
        ['get_indicators', { interval: '1h', until: T + DAY }],
        ['get_levels', { to: new Date(T + 2 * DAY).toISOString() }],
        ['get_tape', { interval: '1h', end_time: 'tomorrow' }],
    ] as const;
    for (const [name, args] of late) {
        const r = await call(name, args);
        assert.ok(r.isError && /REFUSED/.test(r.text), `${name} ${JSON.stringify(args)} must be refused, got: ${r.text.slice(0, 200)}`);
    }

    // ── no bar that closes after T reaches get_tape, on any interval ──
    for (const [interval, step] of Object.entries(STEPS)) {
        const r = await call('get_tape', { interval, bars: 500 });
        assert.equal(r.isError, false, r.text);
        const tape = JSON.parse(r.text) as { rows: Array<[string, number, number, number, number, number]>; last_close: string };
        assert.ok(tape.rows.length > 0, interval);
        for (const row of tape.rows) {
            assert.ok(Date.parse(row[0]) + step <= T, `${interval} bar ${row[0]} closes after T`);
            assert.ok(row.slice(1, 5).every(v => (v as number) < POISON), `${interval} bar ${row[0]} carries a post-T price`);
        }
        assert.ok(Date.parse(tape.last_close) <= T);
    }
    // An earlier end is allowed and honored.
    const earlier = JSON.parse((await call('get_tape', { interval: '1h', bars: 10, end_time: new Date(T - 10 * HOUR).toISOString() })).text) as { last_close: string };
    assert.equal(Date.parse(earlier.last_close), T - 10 * HOUR);

    // ── the computed reads print no post-T number ──
    for (const interval of Object.keys(STEPS)) {
        const r = await call('get_indicators', { interval });
        assert.equal(r.isError, false, `${interval}: ${r.text}`);
        assert.ok(numbersIn(r.text).every(v => Math.abs(v) < POISON / 10), `get_indicators ${interval} leaked a post-T price`);
    }
    const levels = await call('get_levels');
    assert.equal(levels.isError, false, levels.text);
    assert.ok(numbersIn(levels.text).every(v => Math.abs(v) < POISON / 10), 'get_levels leaked a post-T price');

    // ── one decision, refused-not-repaired ──
    assert.equal((await call('submit_signal', { direction: 'long', entry: 100, stop: 101, target: 103, conviction: 3, thesis: 'x' })).isError, true);
    assert.equal((await call('submit_signal', { direction: 'long', entry: 100, stop: 99, target: 103, conviction: 0, thesis: 'x' })).isError, true);
    assert.equal((await call('submit_signal', { direction: 'long', entry: 100, stop: 99, target: 103, conviction: 3, thesis: 'test' })).isError, false);
    assert.match((await call('abstain', { reason: 'second thoughts' })).text, /already decided/);

    // ── the results file: the refusals, the fetch log, the grounding set ──
    const state = JSON.parse(fs.readFileSync(resultsFile, 'utf8')) as {
        refusals: unknown[]; fetches: Array<{ endMs: number }>; servedPrices: number[]; decision: { kind: string; conviction: number };
    };
    assert.equal(state.refusals.length, late.length);
    assert.ok(state.fetches.length > 0 && state.fetches.every(f => f.endMs <= T), 'a fetch window ended after T');
    assert.ok(state.servedPrices.length > 0 && state.servedPrices.every(p => p < POISON));
    assert.equal(state.decision.kind, 'signal');
    assert.equal(state.decision.conviction, 3);
});

test('a time argument is checked whatever it is called, and an unreadable one is refused', () => {
    assert.deepEqual(em.futureArgs({ interval: '1h', bars: 500 }, T), []);
    assert.equal(em.futureArgs({ end_time: new Date(T).toISOString() }, T).length, 0, 'T itself is allowed');
    assert.equal(em.futureArgs({ startTime: T + 1 }, T).length, 1);
    assert.equal(em.futureArgs({ since: Math.floor((T + DAY) / 1000) }, T).length, 1, 'epoch seconds are read as seconds');
    assert.equal(em.futureArgs({ date: 'next week' }, T).length, 1);
});

test('a bracket is refused, never repaired', () => {
    assert.equal(em.bracketProblem({ direction: 'long', entry: 100, stop: 99, target: 102 }), null);
    assert.ok(em.bracketProblem({ direction: 'short', entry: 100, stop: 99, target: 102 }));
    assert.ok(em.bracketProblem({ direction: 'up', entry: 100, stop: 99, target: 102 }));
    assert.ok(em.bracketProblem({ direction: 'long', entry: 100, stop: -1, target: 102 }));
});

test('the gate: worse than the baseline CI fails; inside it holds; errors make a run incomplete', () => {
    const summary = (mean: number, errors = 0) => ({ moments: 20, errors, errorShare: errors / 20, primary: { mean, ci: [mean - 0.1, mean + 0.1] } });
    const baseline = { summary: { desk: { primary: { mean: -0.2, ci: [-0.3, -0.1] } }, claude: { primary: { mean: 0, ci: null } } } };
    const v = (s: Record<string, unknown>) => agentEval.gateVerdicts(s, baseline) as Array<{ harness: string; verdict: string; fail: boolean }>;
    assert.deepEqual(v({ desk: summary(-0.35) }).map(x => [x.verdict, x.fail]), [['WORSE', true]]);
    assert.deepEqual(v({ desk: summary(-0.25) }).map(x => [x.verdict, x.fail]), [['HOLDS', false]]);
    assert.deepEqual(v({ desk: summary(0.5, 3) }).map(x => [x.verdict, x.fail]), [['INCOMPLETE', true]]);
    assert.deepEqual(v({ claude: summary(-1) }).map(x => [x.verdict, x.fail]), [['NOT GATED', false]]);
    assert.deepEqual(v({ codex: summary(-1) }).map(x => [x.verdict, x.fail]), [['NOT GATED', false]]);
});

test('--harness repeats and comma-separates; the desk reply maps onto the same tool calls', () => {
    const { harnesses, rest } = agentEval.splitHarnessArgs(['--harness', 'claude', '--samples', '6', '--harness=desk,codex', '--harness', 'claude']);
    assert.deepEqual(harnesses, ['claude', 'desk', 'codex']);
    assert.deepEqual(rest, ['--samples', '6']);
    assert.deepEqual(agentEval.deskCall('ok {"direction":"abstain","reason":"chop"}'), { tool: 'abstain', args: { reason: 'chop' } });
    assert.equal(agentEval.deskCall('{"direction":"long","entry":1,"stop":0.9,"target":1.2,"conviction":2,"thesis":"t"}').args.conviction, 2);
    assert.equal(agentEval.deskCall('no json'), null);
});
