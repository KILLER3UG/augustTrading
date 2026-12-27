/**
 * boot-probe: checks that the production build starts. Some faults, such as a circular import, only show there and not
 * on the dev server.
 * It serves `dist/`, seeds a profile, opens the Analyze page and fails on any page error. It looks twice, so a crash
 * after the first render counts too.
 * Usage: npm run build && node scripts/boot-probe.cjs (PROBE_PORT, default 4183)
 */

const { spawn } = require('child_process');
const { chromium } = require('@playwright/test');

const PORT = process.env.PROBE_PORT ? Number(process.env.PROBE_PORT) : 4183;
const BASE = `http://127.0.0.1:${PORT}`;

// Block the exchanges in Chromium's DNS, so that a call fails at once and no test reaches the internet. Playwright's
// page.route() can't do this: any route handler also breaks the probe's own local pages (net::ERR_ABORTED).
const PROBE_CHROMIUM_ARGS = [`--host-resolver-rules=${[
    'MAP binance.com ~NOTFOUND', 'MAP *.binance.com ~NOTFOUND',
    'MAP okx.com ~NOTFOUND', 'MAP *.okx.com ~NOTFOUND',
    'MAP deribit.com ~NOTFOUND', 'MAP *.deribit.com ~NOTFOUND',
    'MAP bybit.com ~NOTFOUND', 'MAP *.bybit.com ~NOTFOUND',
].join(', ')}`];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(url, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(url);
            if (res.ok || res.status === 404) return true;
        } catch { /* not up yet */ }
        await sleep(250);
    }
    return false;
}

/** Seed a profile, and choose it and the page before the app loads. */
async function seedProfile(page) {
    await page.goto(`${BASE}/favicon.ico`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('last_active_user', 'Probe User');
        localStorage.setItem('august_surface_v1', 'trade');
        sessionStorage.setItem('activeUsername', 'Probe User');
    });
    await page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('FuturesAI-DB', 1);
            request.onupgradeneeded = () => {
                if (!request.result.objectStoreNames.contains('userProfiles')) {
                    request.result.createObjectStore('userProfiles', { keyPath: 'username' });
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const transaction = db.transaction('userProfiles', 'readwrite');
        transaction.objectStore('userProfiles').put({
            username: 'Probe User',
            conversations: [],
            tradeLog: [],
            tradeSummaries: [],
            finalTradeSummary: null,
            settings: { activeFrameworks: [] },
        });
        await new Promise((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
        });
        db.close();
    });
}

async function main() {
    // With PROBE_REUSE=1 a preview is already running. Start vite with node, not npx, so that stopping it really stops
    // the server.
    const VITE_BIN = require('path').join(__dirname, '..', 'node_modules', 'vite', 'bin', 'vite.js');
    const server = process.env.PROBE_REUSE
        ? null
        : spawn(process.execPath, [VITE_BIN, 'preview', '--port', String(PORT), '--strictPort'], {
            cwd: require('path').join(__dirname, '..'),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
    let serverOut = '';
    if (server) {
        server.stdout.on('data', (d) => { serverOut += String(d); });
        server.stderr.on('data', (d) => { serverOut += String(d); });
    }

    // Only set this on a failure. Calling process.exit() here would skip the `finally` and leave the server running.
    let failed = false;
    try {
        if (!(await waitForServer(BASE))) {
            console.error('BOOT PROBE FAIL: vite preview never came up on', BASE, '\n', serverOut);
            failed = true;
        } else {
            console.log('[probe] server reachable');

            // `probe:fast` passes its browser in AUGUST_PROBE_WS_ENDPOINT, so both probes share one.
            const browser = process.env.AUGUST_PROBE_WS_ENDPOINT
                ? await chromium.connect(process.env.AUGUST_PROBE_WS_ENDPOINT)
                : await chromium.launch({ headless: true, args: PROBE_CHROMIUM_ARGS });
            console.log('[probe] browser launched');
            const page = await browser.newPage();
            const pageErrors = [];
            page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

            await seedProfile(page);
            console.log('[probe] profile seeded');
            await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

            // Splash must clear (the v1.0.20 crash symptom WAS a splash hang)…
            await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 20000 });
            // The Analyze page loads later, from its own files.
            await page.waitForSelector('[data-testid="trade-view"]', { timeout: 20000 });

            // Look again after some seconds, for a crash after the first render.
            await sleep(3000);
            const aliveAfter = await page.locator('[data-testid="trade-view"]').count();
            const dockCount = await page.locator('[data-testid="trade-chat-panel"]').count();

            await browser.close();

            if (pageErrors.length > 0) {
                console.error('BOOT PROBE FAIL: page errors during prod boot:');
                for (const e of pageErrors) console.error('---\n' + e);
                failed = true;
            }
            if (aliveAfter !== 1) {
                console.error('BOOT PROBE FAIL: trade surface gone on the liveness re-sample');
                failed = true;
            }
            if (dockCount < 1) {
                console.error('BOOT PROBE FAIL: Chart AI dock did not render');
                failed = true;
            }
            if (!failed) {
                console.log('BOOT PROBE OK — prod bundle boots, Analyze surface + Chart AI dock render, zero pageerrors.');
            }
        }
    } catch (err) {
        // A timeout is a failure too.
        console.error('BOOT PROBE FAIL (driver):', err);
        failed = true;
    } finally {
        if (server) server.kill('SIGTERM');
    }
    process.exit(failed ? 1 : 0);
}

main().catch((err) => {
    // Something failed outside main()'s own handling, such as loading a module.
    console.error('BOOT PROBE FAIL (driver):', err);
    process.exit(1);
});
