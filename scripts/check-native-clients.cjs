#!/usr/bin/env node
/**
 * check-native-clients — the native agent clients a build is about to ship
 * are really there and really answer.
 *
 *   node scripts/check-native-clients.cjs [dir]     (default: target/release)
 *
 * The native overlay (src-tauri/tauri.native.conf.json) bundles the exes as
 * resources; an installer built without `npm run build:native` would ship only
 * the Node clients. The release workflow runs this against the bundled
 * resources (target/release/agentClient) to make that a failure instead. The check is behavioural, not a file listing:
 * august-mcp must answer an MCP `initialize` and list its offline tools, and
 * august-cli must run an offline quant command — with discovery pointed at a
 * file that does not exist, so no live desk is ever touched.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = process.platform === 'win32' ? '.exe' : '';
const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'target', 'release'));
const env = { ...process.env, AUGUST_BRIDGE_CONFIG: path.join(os.tmpdir(), 'august-no-bridge-here.json') };
const failures = [];

const fail = (msg) => { failures.push(msg); };

for (const name of ['august-mcp', 'august-cli']) {
    const file = path.join(dir, name + EXE);
    if (!fs.existsSync(file)) fail(`${file} is missing — run \`npm run build:native\` before packaging`);
}

if (failures.length === 0) {
    const mcp = spawnSync(path.join(dir, 'august-mcp' + EXE), [], {
        env,
        timeout: 20_000,
        encoding: 'utf8',
        input: [
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'release-check' } } },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        ].map(m => JSON.stringify(m)).join('\n') + '\n',
    });
    const replies = new Map();
    for (const line of String(mcp.stdout || '').split(/\r?\n/)) {
        try {
            const m = JSON.parse(line);
            if (m && m.id !== undefined) replies.set(m.id, m);
        } catch { /* not a JSON-RPC line */ }
    }
    if (!replies.get(1)?.result?.serverInfo) fail(`august-mcp did not answer initialize (exit ${mcp.status}): ${String(mcp.stderr || mcp.error || '').slice(0, 300)}`);
    const tools = (replies.get(2)?.result?.tools || []).map(t => t.name);
    if (!tools.includes('august_offline_replay')) fail(`august-mcp tools/list lacks august_offline_replay (got ${tools.length} tools)`);

    const candles = path.join(os.tmpdir(), `august-native-check-${process.pid}.json`);
    const bars = Array.from({ length: 60 }, (_, i) => {
        const c = 100 + Math.sin(i / 5) * 3;
        return { time: 1_700_000_000_000 + i * 60_000, open: c, high: c + 1, low: c - 1, close: c, volume: 10 };
    });
    fs.writeFileSync(candles, JSON.stringify(bars));
    try {
        const cli = spawnSync(path.join(dir, 'august-cli' + EXE), ['quant', 'indicators', '--candles', candles], { env, timeout: 20_000, encoding: 'utf8' });
        let out = null;
        try { out = JSON.parse(cli.stdout); } catch { /* reported below */ }
        if (cli.status !== 0 || !out) fail(`august-cli quant indicators failed (exit ${cli.status}): ${String(cli.stderr || cli.error || '').slice(0, 300)}`);
    } finally {
        fs.rmSync(candles, { force: true });
    }
}

if (failures.length > 0) {
    for (const f of failures) console.error(`check-native-clients: ${f}`);
    process.exit(1);
}
const size = (n) => fs.statSync(path.join(dir, n + EXE)).size;
console.log(`check-native-clients OK — ${dir}: august-mcp${EXE} ${size('august-mcp')} B, august-cli${EXE} ${size('august-cli')} B; MCP initialize + tools/list answered, offline quant ran.`);
