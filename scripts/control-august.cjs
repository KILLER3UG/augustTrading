#!/usr/bin/env node
/**
 * control-august — drive the running app from a shell, one JSON line per call.
 *
 * WHY. The probes prove the app in one long scripted run. An agent changing
 * the app needs the same eyes and hands one step at a time: look, click,
 * look again. `start` opens ONE browser on the dev server and keeps it; every
 * other command connects to that same page over CDP, acts, prints a single
 * JSON object and exits. State lives under node_modules/.cache/control-august.
 *
 *   npm run control -- doctor                    # is the server up, is a session open, what next
 *   npm run control -- start [--url U] [--headed]
 *   npm run control -- snapshot [--all]          # testids, roles, names, visible text
 *   npm run control -- click <target> [--dry-run]
 *   npm run control -- type <target> <text> [--enter] [--dry-run]
 *   npm run control -- press <key>               # e.g. Alt+4, Control+B, Escape
 *   npm run control -- eval "<js expression>"
 *   npm run control -- screenshot [file.png]
 *   npm run control -- console [--errors] [--last N]
 *   npm run control -- wait-settle [--quiet 500] [--timeout 10000]
 *   npm run control -- wait-turn [--timeout 120000]
 *   npm run control -- stop
 *
 * A <target> is a data-testid by default, or `css:<selector>`, `text:<text>`,
 * or `role:<role>:<accessible name>`.
 *
 * `wait-settle` means "the DOM and the network went quiet", NOT "the model's
 * turn finished": a stream can pause longer than the quiet window. Use
 * `wait-turn` for that (the conversation log stops being aria-busy and the
 * composer accepts input again).
 *
 * Exit 0 with `"ok": true`, or exit 1 with `"ok": false`, an `error` and a
 * `next` that says what to do about it.
 */
/* global getComputedStyle, performance, MutationObserver, PerformanceObserver -- read inside page.evaluate, where they are the page's */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { sleep, waitForServer, isPortFree } = require('./probe-helpers.cjs');

const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'node_modules', '.cache', 'control-august');
const STATE_FILE = path.join(STATE_DIR, 'session.json');
const LOG_FILE = path.join(STATE_DIR, 'console.jsonl');
const DEFAULT_URL = 'http://127.0.0.1:3000';

const out = (obj) => { process.stdout.write(`${JSON.stringify(obj)}\n`); };
const fail = (error, next) => { out({ ok: false, error, next }); process.exit(1); };

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
/** Flags that take a value; every other `--flag` is a switch. */
const VALUE_FLAGS = new Set(['--url', '--quiet', '--timeout', '--last']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(args[i - 1])));

const readState = () => {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function connect() {
    const state = readState();
    if (!state || !alive(state.pid)) fail('no control session is open', 'run: npm run control -- start');
    const { chromium } = require('@playwright/test');
    let browser;
    try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.cdpPort}`);
    } catch (e) {
        fail(`the session's browser did not answer on CDP port ${state.cdpPort}: ${e.message}`, 'run: npm run control -- stop, then start');
    }
    const page = browser.contexts()[0]?.pages()[0];
    if (!page) fail('the session has no open page', 'run: npm run control -- stop, then start');
    return { state, page };
}

/** A <target> as a Playwright locator, plus how it was read. */
function locate(page, target) {
    if (!target) fail('no target given', 'pass a data-testid, css:<selector>, text:<text> or role:<role>:<name>; run snapshot to see them');
    if (target.startsWith('css:')) return page.locator(target.slice(4));
    if (target.startsWith('text:')) return page.getByText(target.slice(5), { exact: false });
    if (target.startsWith('role:')) {
        const [, role, ...name] = target.split(':');
        return page.getByRole(role, name.length ? { name: name.join(':') } : {});
    }
    return page.getByTestId(target);
}

async function resolveOne(page, target) {
    const loc = locate(page, target);
    const count = await loc.count();
    if (count === 0) fail(`nothing matches ${target}`, 'run snapshot (or snapshot --all) and pick a target that exists');
    const visible = [];
    for (let i = 0; i < count; i++) if (await loc.nth(i).isVisible()) visible.push(i);
    if (visible.length === 0) fail(`${target} matches ${count} element(s), none visible`, 'open the surface that shows it first (press Alt+1 / Alt+4, or click its trigger)');
    if (visible.length > 1) fail(`${target} matches ${visible.length} visible elements`, 'narrow it: css:<selector>, or role:<role>:<name>');
    const el = loc.nth(visible[0]);
    const describe = await el.evaluate((n) => ({
        tag: n.tagName.toLowerCase(),
        testid: n.getAttribute('data-testid'),
        role: n.getAttribute('role'),
        name: n.getAttribute('aria-label') || n.getAttribute('title') || (n.textContent || '').trim().slice(0, 80),
        disabled: n.disabled === true || n.getAttribute('aria-disabled') === 'true',
    }));
    return { el, describe };
}

const commands = {
    async doctor() {
        const state = readState();
        const url = state?.url || option('url', DEFAULT_URL);
        const server = await waitForServer(url, 1500);
        const session = !!state && alive(state.pid);
        const checks = [
            { name: 'dev server answers', ok: server, detail: url },
            { name: 'control session open', ok: session, detail: session ? `pid ${state.pid}, CDP ${state.cdpPort}` : 'none' },
        ];
        let pageUrl = null;
        if (session) {
            try { const { page } = await connect(); pageUrl = page.url(); } catch { /* reported below */ }
            checks.push({ name: 'session page reachable', ok: !!pageUrl, detail: pageUrl || 'no page' });
        }
        const next = !server ? 'start the dev server: npm run dev (port 3000)'
            : !session ? 'run: npm run control -- start'
                : 'run: npm run control -- snapshot';
        out({ ok: checks.every((c) => c.ok), checks, next });
    },

    async start() {
        const state = readState();
        if (state && alive(state.pid)) return out({ ok: true, already: true, ...state, next: 'run: npm run control -- snapshot' });
        const url = option('url', DEFAULT_URL);
        if (!(await waitForServer(url, 5000))) fail(`nothing answers at ${url}`, 'start the dev server: npm run dev, or pass --url');
        let cdpPort = 9333;
        while (!(await isPortFree(cdpPort))) cdpPort += 1;
        fs.mkdirSync(STATE_DIR, { recursive: true });
        fs.writeFileSync(LOG_FILE, '');
        const child = spawn(process.execPath, [__filename, '__serve', url, String(cdpPort), flag('headed') ? 'headed' : 'headless'], {
            cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
        });
        child.unref();
        // The first load of a cold dev server can take ~40s (Vite transforms
        // the module graph on demand), so wait on the session file, not a fixed sleep.
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
            const s = readState();
            if (s && s.ready) return out({ ok: true, ...s, next: 'run: npm run control -- snapshot' });
            await sleep(500);
        }
        fail('the session did not become ready in 120s', 'check the dev server in a browser; then stop and start again');
    },

    async __serve() {
        const [url, port, mode] = positional.slice(1);
        const { chromium } = require('@playwright/test');
        const browser = await chromium.launch({ headless: mode !== 'headed', args: [`--remote-debugging-port=${port}`] });
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        const log = (entry) => fs.appendFileSync(LOG_FILE, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
        page.on('console', (m) => log({ type: m.type(), text: m.text().slice(0, 2000) }));
        page.on('pageerror', (e) => log({ type: 'pageerror', text: String(e && e.stack || e).slice(0, 4000) }));
        fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, cdpPort: Number(port), url, ready: false }));
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
        fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, cdpPort: Number(port), url, ready: true }));
        browser.on('disconnected', () => process.exit(0));
        await new Promise(() => { /* held open until stop */ });
    },

    async stop() {
        const state = readState();
        if (state && alive(state.pid)) { try { process.kill(state.pid); } catch { /* gone */ } }
        try { fs.unlinkSync(STATE_FILE); } catch { /* none */ }
        out({ ok: true, stopped: !!state });
    },

    async snapshot() {
        const { page } = await connect();
        const all = flag('all');
        const rows = await page.evaluate((everything) => {
            const sel = everything
                ? '[data-testid], button, a[href], input, textarea, select, [role]'
                : '[data-testid], button, a[href], input, textarea, select, [role="tab"], [role="menuitem"], [role="dialog"], [role="log"]';
            const seen = new Set();
            const rowsOut = [];
            for (const n of document.querySelectorAll(sel)) {
                if (seen.has(n)) continue; seen.add(n);
                const r = n.getBoundingClientRect();
                const visible = r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden';
                if (!visible && !everything) continue;
                rowsOut.push({
                    testid: n.getAttribute('data-testid') || undefined,
                    tag: n.tagName.toLowerCase(),
                    role: n.getAttribute('role') || undefined,
                    name: (n.getAttribute('aria-label') || n.getAttribute('title') || '').slice(0, 80) || undefined,
                    text: (n.innerText || n.value || '').trim().replace(/\s+/g, ' ').slice(0, 80) || undefined,
                    disabled: n.disabled === true || n.getAttribute('aria-disabled') === 'true' || undefined,
                    visible: everything ? visible : undefined,
                });
                if (rowsOut.length >= 400) break;
            }
            return rowsOut;
        }, all);
        out({ ok: true, url: page.url(), title: await page.title(), count: rows.length, elements: rows });
    },

    async click() {
        const { page } = await connect();
        const { el, describe } = await resolveOne(page, positional[1]);
        if (describe.disabled) fail(`${positional[1]} is disabled`, 'do what enables it first (fill the field it waits on, finish the running turn)');
        if (flag('dry-run')) return out({ ok: true, dryRun: true, would: 'click', target: describe });
        await el.click();
        out({ ok: true, clicked: describe });
    },

    async type() {
        const { page } = await connect();
        const text = positional[2];
        if (text === undefined) fail('no text given', 'usage: type <target> "<text>" [--enter]');
        const { el, describe } = await resolveOne(page, positional[1]);
        if (flag('dry-run')) return out({ ok: true, dryRun: true, would: 'type', target: describe, text });
        await el.fill(text);
        if (flag('enter')) await el.press('Enter');
        out({ ok: true, typed: text.length, into: describe, entered: flag('enter') });
    },

    async press() {
        const { page } = await connect();
        const key = positional[1];
        if (!key) fail('no key given', 'usage: press <key>, e.g. Alt+4, Control+B, Escape');
        await page.keyboard.press(key);
        out({ ok: true, pressed: key });
    },

    async eval() {
        const { page } = await connect();
        const expr = positional[1];
        if (!expr) fail('no expression given', 'usage: eval "<js expression>"');
        try {
            const value = await page.evaluate((code) => (0, eval)(code), expr);
            out({ ok: true, value });
        } catch (e) {
            fail(`the expression threw: ${e.message.split('\n')[0]}`, 'fix the expression; the page is unchanged');
        }
    },

    async screenshot() {
        const { page } = await connect();
        const file = path.resolve(positional[1] || path.join(STATE_DIR, `shot-${Date.now()}.png`));
        await page.screenshot({ path: file });
        out({ ok: true, file });
    },

    async console() {
        let lines = [];
        try { lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none yet */ }
        if (flag('errors')) lines = lines.filter((l) => l.type === 'error' || l.type === 'pageerror');
        const last = Number(option('last', 50));
        out({ ok: true, count: lines.length, entries: lines.slice(-last) });
    },

    async 'wait-settle'() {
        const { page } = await connect();
        const quiet = Number(option('quiet', 500));
        const timeout = Number(option('timeout', 10000));
        const settled = await page.evaluate(({ quietMs, timeoutMs }) => new Promise((resolve) => {
            let last = performance.now();
            const mo = new MutationObserver(() => { last = performance.now(); });
            mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
            const po = new PerformanceObserver(() => { last = performance.now(); });
            try { po.observe({ type: 'resource', buffered: false }); } catch { /* older engines */ }
            const start = performance.now();
            const tick = () => {
                const now = performance.now();
                if (now - last >= quietMs) { mo.disconnect(); po.disconnect(); resolve(true); return; }
                if (now - start >= timeoutMs) { mo.disconnect(); po.disconnect(); resolve(false); return; }
                setTimeout(tick, 50);
            };
            tick();
        }), { quietMs: quiet, timeoutMs: timeout });
        if (!settled) fail(`the page did not go quiet for ${quiet}ms within ${timeout}ms`, 'something keeps changing (a stream, a ticker): use wait-turn for a model turn, or a longer --timeout');
        out({ ok: true, settled: true, quietMs: quiet });
    },

    async 'wait-turn'() {
        const { page } = await connect();
        const timeout = Number(option('timeout', 120000));
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const done = await page.evaluate(() => {
                const busy = [...document.querySelectorAll('[role="log"]')].some((l) => l.getAttribute('aria-busy') === 'true');
                const ta = document.querySelector('textarea');
                return !busy && !!ta && !ta.disabled;
            });
            if (done) return out({ ok: true, turnFinished: true });
            await sleep(250);
        }
        fail(`the turn did not finish within ${timeout}ms`, 'check the model with screenshot or console --errors; press the Stop button with click role:button:Stop');
    },
};

(async () => {
    const name = positional[0];
    const run = commands[name];
    if (!run) fail(`unknown command: ${name || '(none)'}`, `commands: ${Object.keys(commands).filter((c) => !c.startsWith('__')).join(', ')}`);
    try { await run(); } catch (e) { fail(String(e && e.message || e).split('\n')[0], 'run: npm run control -- doctor'); }
    if (name !== '__serve') process.exit(0);
})();
