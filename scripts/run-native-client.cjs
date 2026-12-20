#!/usr/bin/env node
/**
 * run-native-client — launches the native Rust `august-cli` or `august-mcp`
 * binary directly (target/release → target/debug → cargo run fallback) so
 * `npm run august` and `npm run august:mcp` stay zero-duplication wrappers
 * over `crates/august-cli`.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const bin = process.argv[2];
if (bin !== 'august-cli' && bin !== 'august-mcp') {
    process.stderr.write('usage: run-native-client <august-cli|august-mcp> [args...]\n');
    process.exit(1);
}
const args = process.argv.slice(3);
const suffix = process.platform === 'win32' ? '.exe' : '';
const candidates = [
    path.join(ROOT, 'target', 'release', `${bin}${suffix}`),
    path.join(ROOT, 'target', 'debug', `${bin}${suffix}`),
];
const exe = candidates.find(p => fs.existsSync(p));
const res = exe
    ? spawnSync(exe, args, { stdio: 'inherit', cwd: ROOT })
    : spawnSync('cargo', ['run', '--quiet', '-p', 'august-cli', '--bin', bin, '--', ...args], { stdio: 'inherit', cwd: ROOT });

if (res.error) {
    process.stderr.write(`run-native-client: ${res.error.message}\n`);
    process.exit(1);
}
process.exit(typeof res.status === 'number' ? res.status : 1);
