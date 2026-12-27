#!/usr/bin/env node
/**
 * installer-smoke: starts the packaged desktop app and checks that it works, before a release.
 * It controls the app's window through the DevTools port, seeds a profile and checks that:
 * - `window.electronAPI.getVersion()` answers the version in package.json;
 * - the Analyze page with chart and chat shows, is still there later, and has no page errors.
 * The browser profile is in a temporary folder, but the saved files are in the real `%APPDATA%`. So it runs only in CI,
 * or with INSTALLER_SMOKE_ALLOW_LOCAL=1 on a computer whose August data may be lost.
 * `AUGUST_SMOKE_TEST=1` keeps the app from handing over to an August that is already open.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('@playwright/test');
const { sanitizeEnv } = require('./probe-process.cjs');
const { isBenign } = require('./smoke-console.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROBE_TIMEOUT_MS = Number(process.env.INSTALLER_SMOKE_TIMEOUT_MS) || 120000;
const LIVE_SAMPLE_MS = 3000;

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
 * Save a test profile where the desktop app keeps it, in the file store (`user_profile_v1_<name>`). One in IndexedDB
 * would not be read.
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
        // The file name as storeBackend.ts › fileKeyFor makes it. The store itself refuses a space.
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
            // The app opens the DevTools port only with this and AUGUST_SMOKE_TEST=1 (src-tauri/src/lib.rs ›
            // smoke_devtools_port).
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
