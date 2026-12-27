/**
 * probe-process: starts child programs for the desktop probes, without keys or proxies in their environment, and keeps
 * the end of their output.
 */
const { spawn, spawnSync } = require('child_process');

// How much output to keep. Only the end explains a failure.
const OUTPUT_TAIL_CHARS = 20000;
const SENSITIVE_ENV_KEY = /(?:^|_)(?:API|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|KEY)(?:_|$)|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|AWS|AZURE|GITHUB|NPM|PROVIDER|COHERE|MISTRAL|DEEPSEEK|GROQ|PERPLEXITY|CLOUDFLARE|STRIPE|SENDGRID|MAILGUN)/i;
const PROXY_ENV_KEY = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;
const FORBIDDEN_ENV_KEY = /^(?:NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i;

function parseTimeout(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * The environment for a child, without keys, proxies and hooks. AUGUST_SMOKE_TEST is never passed on by itself; the
 * caller sets it.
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
 * Run a command and show its output. Fails on a non-zero exit or a timeout, which stops all its programs. The error has
 * the last OUTPUT_TAIL_CHARS characters.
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
