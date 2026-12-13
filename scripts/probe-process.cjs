/**
 * probe-process — the process/env plumbing the desktop probes share.
 *
 * installed-app-probe and installer-smoke both launch a packaged Electron app
 * as a child process, and each carried its own copy of these four helpers. The
 * copies had drifted (a 16k vs 20k output tail, a different exit message), so
 * they live here now. The one difference that is NOT drift stays a caller
 * decision: installer-smoke sets AUGUST_SMOKE_TEST so the packaged main process
 * refuses provider requests, while installed-app-probe deletes it because its
 * mock-driven card turns need providers to answer.
 */
const { spawn, spawnSync } = require('child_process');

// One bound for every caller. The tail is failure evidence, and a long build
// log is only useful at its end, so 20k is the window worth keeping.
// installer-smoke kept 20k and installed-app-probe 16k before this module
// existed; that difference was drift, not a requirement, so it is not a
// per-caller option.
const OUTPUT_TAIL_CHARS = 20000;
const SENSITIVE_ENV_KEY = /(?:^|_)(?:API|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|KEY)(?:_|$)|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|AWS|AZURE|GITHUB|NPM|PROVIDER|COHERE|MISTRAL|DEEPSEEK|GROQ|PERPLEXITY|CLOUDFLARE|STRIPE|SENDGRID|MAILGUN)/i;
const PROXY_ENV_KEY = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;
const FORBIDDEN_ENV_KEY = /^(?:NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i;

function parseTimeout(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Credential-free, proxy-free, hook-free environment for a child process.
 * AUGUST_SMOKE_TEST is never inherited: the caller decides whether the child
 * is a smoke run (see the header).
 */
function sanitizeEnv(source = process.env, { smokeTest = false } = {}) {
    const result = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue;
        if (SENSITIVE_ENV_KEY.test(key) || PROXY_ENV_KEY.test(key) || FORBIDDEN_ENV_KEY.test(key)) continue;
        result[key] = String(value);
    }
    delete result.AUGUST_SMOKE_TEST;
    if (smokeTest) result.AUGUST_SMOKE_TEST = '1';
    result.ELECTRON_DISABLE_SECURITY_WARNINGS = '1';
    return result;
}

/** Kill a child and its descendants; best-effort, never throws. */
function terminateProcessTree(child) {
    if (!child || child.pid === undefined) return;
    if (process.platform === 'win32') {
        try {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch { /* best-effort */ }
        return;
    }
    try { child.kill('SIGTERM'); } catch { /* best-effort */ }
}

/**
 * Run a command to completion, streaming its output. Rejects on a non-zero
 * exit or a timeout (the process tree is killed first). Keeps the last
 * OUTPUT_TAIL_CHARS characters for the error message.
 */
function runCommand(command, args, { timeoutMs, env, cwd }) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let settled = false;
        let output = '';
        const append = (chunk) => { output = (output + String(chunk)).slice(-OUTPUT_TAIL_CHARS); process.stdout.write(String(chunk)); };
        child.stdout.on('data', append);
        child.stderr.on('data', append);
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            terminateProcessTree(child);
            reject(new Error(`${command} timed out after ${timeoutMs}ms\n${output}`));
        }, timeoutMs);
        child.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
        child.on('exit', (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`${command} exited with code=${code} signal=${signal}\n${output}`));
        });
    });
}

module.exports = { parseTimeout, sanitizeEnv, terminateProcessTree, runCommand };
