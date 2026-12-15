#!/usr/bin/env node
/**
 * installer-smoke — the packaged Tauri app launches and renders (release gate).
 *
 * Launches the BUILT desktop executable (not the dev server), attaches
 * Playwright to its WebView2 over the Chrome DevTools Protocol, seeds a probe
 * profile, and proves the first surface mounts and stays mounted with zero
 * renderer page errors:
 *   - the Tauri bridge is present (`window.__TAURI_INTERNALS__`) and
 *     `window.electronAPI.getVersion()` answers the package version;
 *   - the Analyze surface, chart pane, dock, chat panel and composer render,
 *     and are still there after a liveness re-sample.
 *
 * ISOLATION. The WebView2 profile lives in a scratch folder
 * (`WEBVIEW2_USER_DATA_FOLDER`), so the probe's seeded storage never touches a
 * real install's chats. The Rust side still resolves its file store under the
 * real `%APPDATA%`, so this gate runs only in CI (or with
 * INSTALLER_SMOKE_ALLOW_LOCAL=1 on a machine whose desktop data you can spare).
 *
 * SINGLE INSTANCE. A normal launch hands itself to an August already running
 * (`tauri-plugin-single-instance`) and exits. Under `AUGUST_SMOKE_TEST=1` the
 * shell neither takes nor checks that lock (src-tauri/src/background.rs ›
 * `Launch::single_instance`), so the exe this script starts is always the one
 * it drives, even with the trader's August sitting in the tray. That stray
 * instance still shares the `%APPDATA%` store: the local caveat above.
 *
 * Usage:
 *   npm run tauri:build            # produces target/release/august-tauri.exe
 *   npm run installer-smoke
 *   INSTALLER_SMOKE_EXECUTABLE=<exe> npm run installer-smoke
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('@playwright/test');
const { sanitizeEnv } = require('./probe-process.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROBE_TIMEOUT_MS = Number(process.env.INSTALLER_SMOKE_TIMEOUT_MS) || 120000;
const LIVE_SAMPLE_MS = 3000;

const BENIGN_CONSOLE_PATTERNS = [
    /fapi[12]?\.binance\.com.*(?:CORS|ERR_FAILED)/i,
    /data-api\.binance\.vision.*(?:CORS|ERR_FAILED)/i,
    /net::ERR_(?:FAILED|ABORTED|CONNECTION_REFUSED|TIMED_OUT|INTERNET_DISCONNECTED|BLOCKED_BY_CLIENT|NAME_NOT_RESOLVED)/i,
    /^Failed to load resource: net::ERR_(?:FAILED|BLOCKED_BY_CLIENT)$/,
    /Blocked by client/i,
    /^All fetch attempts failed for /i,
    /^WebSocket connection to '(?:wss?|https?):\/\/[^']+'.* failed:/i,
    /^Failed to fetch futures ticker for /i,
    // Exchanges geo-block GitHub's US runners (Binance answers 403/451); a
    // refused market-data host is the runner's network, not an app defect.
    /^Failed to load resource: the server responded with a status of 4(?:03|51) \(\) \[https:\/\/[^\]]*(?:binance|bybit|okx|coingecko|deribit|coinbase|kraken)[^\]]*\]$/i,
];
const isBenign = (text) => BENIGN_CONSOLE_PATTERNS.some((pattern) => pattern.test(text));

const pageErrors = [];
const consoleErrors = [];
let child = null;
let appOutput = '';

function findExe() {
    const override = process.env.INSTALLER_SMOKE_EXECUTABLE;
    if (override) {
        const resolved = path.resolve(ROOT, override);
        if (!fs.existsSync(resolved)) throw new Error(`INSTALLER_SMOKE_EXECUTABLE does not exist: ${resolved}`);
        return resolved;
    }
    const exe = path.join(ROOT, 'target', 'release', process.platform === 'win32' ? 'august-tauri.exe' : 'august-tauri');
    if (!fs.existsSync(exe)) throw new Error(`No packaged app at ${exe}: run \`npm run tauri:build\` first`);
    return exe;
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
        server.on('error', reject);
    });
}

async function connect(port) {
    const deadline = Date.now() + 60000;
    let lastError = null;
    while (Date.now() < deadline) {
        if (child && child.exitCode !== null) throw new Error(`The app exited during launch (code ${child.exitCode})\n${appOutput}`);
        try {
            return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }
    throw new Error(`WebView2 never opened its DevTools port: ${lastError}\n${webviewProcesses()}`);
}

async function appPage(browser) {
    const deadline = Date.now() + PROBE_TIMEOUT_MS;
    while (Date.now() < deadline) {
        for (const context of browser.contexts()) {
            const page = context.pages().find((p) => /^(https?:\/\/tauri\.localhost|tauri:)/.test(p.url()));
            if (page) return page;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('No app page (tauri.localhost) appeared in the WebView');
}

/**
 * Seed a probe profile the way the desktop app stores one: in the FILE store
 * (`user_profile_v1_<name>` under storeBackend's file key, dbService › desktopWriteProfile), through the
 * same `window.electronAPI.store` the app uses. On desktop IndexedDB is only a
 * one-time migration source, so a profile seeded there would be carried and
 * dropped, never read. The runner's app data is fresh, so this touches no
 * trader's data.
 */
async function seedProfile(page) {
    const result = await page.evaluate(async () => {
        localStorage.setItem('last_active_user', 'Probe User');
        localStorage.setItem('august_surface_v1', 'trade');
        sessionStorage.setItem('activeUsername', 'Probe User');
        const profile = {
            username: 'Probe User', conversations: [], tradeLog: [], tradeSummaries: [], finalTradeSummary: null,
            settings: { activeFrameworks: [], customInstructions: { general: [] }, isGlobalMemoryEnabled: false },
            updatedAt: new Date().toISOString(),
        };
        // The app writes through storeBackend.ts › fileKeyFor, which maps a
        // key to a safe file name; the raw store refuses a space. Same rule.
        const fileKey = `prefs/${'user_profile_v1_Probe User'.replace(/[^A-Za-z0-9._-]/g, (ch) => `-${ch.codePointAt(0).toString(16)}`)}`;
        const write = await window.electronAPI.store.write(fileKey, JSON.stringify(profile));
        const back = await window.electronAPI.store.read(fileKey);
        return { write, readBack: Boolean(back && back.ok && back.value) };
    });
    if (!result.write?.ok || !result.readBack) throw new Error(`Seeding the probe profile failed: ${JSON.stringify(result)}`);
    console.log('[smoke] probe profile seeded in the desktop file store');
}

async function verifyBridge(page, expectedVersion) {
    const info = await page.evaluate(async () => ({
        tauri: typeof window.__TAURI_INTERNALS__ === 'object',
        version: typeof window.electronAPI?.getVersion === 'function' ? await window.electronAPI.getVersion() : null,
    }));
    if (!info.tauri) throw new Error('The Tauri bridge (__TAURI_INTERNALS__) is missing in the packaged WebView');
    if (String(info.version) !== String(expectedVersion)) {
        throw new Error(`Expected app version ${expectedVersion}, got ${info.version}`);
    }
    console.log(`[smoke] bridge verified: tauri=true version=${info.version}`);
}

async function verifyTradeSurface(page) {
    await page.locator('#splash').waitFor({ state: 'detached', timeout: PROBE_TIMEOUT_MS });
    const locators = ['trade-view', 'trade-chart-pane', 'trade-dock', 'trade-chat-panel'].map((id) => page.getByTestId(id));
    for (const locator of locators) await locator.waitFor({ state: 'visible', timeout: PROBE_TIMEOUT_MS });
    const composer = page.getByTestId('trade-chat-panel').getByTestId('composer-input').first();
    await composer.waitFor({ state: 'visible', timeout: PROBE_TIMEOUT_MS });
    console.log('[smoke] Analyze surface and Chart AI dock are visible');
    // A post-mount crash must not pass because the first paint completed.
    await new Promise((resolve) => setTimeout(resolve, LIVE_SAMPLE_MS));
    const still = await Promise.all([...locators, composer].map((l) => l.isVisible()));
    if (still.some((visible) => !visible)) throw new Error(`Analyze surface disappeared on re-sample: ${JSON.stringify(still)}`);
}

/** What WebView2 was actually running, for a failed attach (Windows only). */
function webviewProcesses() {
    if (process.platform !== 'win32') return '';
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"name='msedgewebview2.exe' or name='august-tauri.exe'\" | ForEach-Object { $_.Name + ' :: ' + $_.CommandLine }"],
    { encoding: 'utf8', timeout: 20000 });
    const lines = String(ps.stdout || '').split(/\r?\n/).filter(Boolean)
        .slice(0, 12)
        .map((line) => `  ${line.slice(0, 400)}`);
    return lines.length ? `running processes:\n${lines.join('\n')}` : 'no msedgewebview2.exe / august-tauri.exe process found';
}

function killTree() {
    if (!child || child.exitCode !== null) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
}

async function main() {
    if (!process.env.CI && process.env.INSTALLER_SMOKE_ALLOW_LOCAL !== '1') {
        console.log('installer-smoke: skipped locally (the packaged app resolves its store under the real %APPDATA%). Set INSTALLER_SMOKE_ALLOW_LOCAL=1 to run it anyway.');
        return;
    }
    const expectedVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    const exe = findExe();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'august-smoke-'));
    const port = await freePort();
    console.log(`[smoke] launching ${exe} (WebView2 profile ${scratch}, CDP ${port})`);
    child = spawn(exe, [], {
        cwd: path.dirname(exe),
        env: {
            // Credential-free: the packaged app must boot without a provider key.
            ...sanitizeEnv(process.env, { smokeTest: true }),
            WEBVIEW2_USER_DATA_FOLDER: scratch,
            // The shell opens WebView2's DevTools port only when this AND
            // AUGUST_SMOKE_TEST=1 are set (src-tauri/src/lib.rs ›
            // smoke_devtools_port); wry overrides WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS.
            AUGUST_SMOKE_CDP_PORT: String(port),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { appOutput += d; });
    child.stderr.on('data', (d) => { appOutput += d; });
    let browser = null;
    try {
        browser = await connect(port);
        const page = await appPage(browser);
        page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));
        page.on('console', (message) => {
            if (message.type() !== 'error') return;
            // "Failed to load resource" names no URL in its text; the location does.
            const where = message.location()?.url || '';
            const text = where && !message.text().includes(where) ? `${message.text()} [${where}]` : message.text();
            if (!isBenign(text)) consoleErrors.push(text);
        });
        await page.waitForLoadState('load');
        await page.waitForFunction(() => typeof window.electronAPI?.store?.write === 'function', null, { timeout: PROBE_TIMEOUT_MS });
        await verifyBridge(page, expectedVersion);
        await seedProfile(page);
        await page.reload({ waitUntil: 'load' });
        await verifyTradeSurface(page);
        if (pageErrors.length) throw new Error(`${pageErrors.length} renderer pageerror(s):\n${pageErrors.join('\n')}`);
        if (consoleErrors.length) throw new Error(`${consoleErrors.length} renderer console.error(s):\n${consoleErrors.join('\n')}`);
        if (child.exitCode !== null) throw new Error(`The app exited unexpectedly (code ${child.exitCode})`);
        console.log('INSTALLER SMOKE OK — packaged Tauri app boots, bridge answers, Analyze surface + dock render, zero pageerrors.');
    } finally {
        if (browser) await browser.close().catch(() => {});
        killTree();
        if (process.env.INSTALLER_SMOKE_KEEP_PROFILE !== '1') fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
}

main().catch((error) => {
    killTree();
    console.error(`INSTALLER SMOKE FAIL: ${error && error.stack || error}`);
    if (appOutput) console.error(`--- app output ---\n${appOutput.slice(-4000)}`);
    process.exitCode = 1;
});
