#!/usr/bin/env node
/**
 * verify:fast: runs all checks that only read, at the same time, and shows the time of each. One failure does not stop
 * the others.
 *   npm run verify:fast          # all
 *   node scripts/verify-fast.cjs test:fast lint   # some
 */
'use strict';

const { spawn } = require('child_process');

const ALL_GATES = [
    'test:fast',
    'check:contracts',
    'check:docs',
    'check:boundaries',
    'check:palette',
    'typecheck',
    'typecheck:scripts',
    'typecheck:cjs',
    'lint',
];

const requested = process.argv.slice(2);
const gates = requested.length > 0 ? requested : ALL_GATES;
const unknown = gates.filter(g => !ALL_GATES.includes(g));
if (unknown.length) {
    console.error(`verify:fast: unknown gate(s): ${unknown.join(', ')}\n  known: ${ALL_GATES.join(', ')}`);
    process.exit(2);
}

const ROOT = require('path').join(__dirname, '..');
const results = [];
let settled = 0;

const runGate = (gate) => new Promise((resolve) => {
    const t0 = Date.now();
    // Print a check's output when it is done, with its name before every line, or the outputs would mix.
    const child = spawn(`npm run ${gate}`, {
        cwd: ROOT,
        shell: true,
        env: { ...process.env, FORCE_COLOR: '0' },
        windowsHide: true,
    });
    let out = '';
    const chunk = (d) => { out += String(d); };
    child.stdout.on('data', chunk);
    child.stderr.on('data', chunk);
    child.on('close', (code) => {
        const ms = Date.now() - t0;
        results.push({ gate, ms, code: code ?? 1, out });
        settled += 1;
        const status = code === 0 ? 'PASS' : 'FAIL';
        console.log(`[${status}] ${gate} — ${(ms / 1000).toFixed(2)}s`);
        if (code !== 0) {
            console.log(out.trim().split('\n').slice(-40).map(l => `    | ${l}`).join('\n'));
        }
        if (settled === gates.length) resolve();
        else resolve();
    });
});

(async () => {
    const t0 = Date.now();
    console.log(`verify:fast — ${gates.length} gates in parallel:\n  ${gates.join('\n  ')}\n`);
    await Promise.all(gates.map(runGate));
    const totalMs = Date.now() - t0;

    results.sort((a, b) => b.ms - a.ms);
    console.log('\n---- verify:fast summary (slowest first) ----');
    for (const { gate, ms, code } of results) {
        console.log(`${code === 0 ? 'PASS' : 'FAIL'}  ${gate.padEnd(22)} ${(ms / 1000).toFixed(2)}s`);
    }
    const failed = results.filter(r => r.code !== 0);
    const sumMs = results.reduce((n, r) => n + r.ms, 0);
    console.log(`\nwall ${(totalMs / 1000).toFixed(2)}s (sequential-equivalent ${(sumMs / 1000).toFixed(2)}s)`
        + ` — ${results.length - failed.length}/${results.length} gates passed`);
    if (failed.length) {
        console.error(`verify:fast FAILED: ${failed.map(f => f.gate).join(', ')}`);
        process.exit(1);
    }
    console.log('verify:fast OK — all gates green.');
})().catch((err) => {
    console.error('verify:fast driver error:', err);
    process.exit(1);
});
