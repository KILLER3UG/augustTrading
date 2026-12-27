/**
 * probe-helpers: what the browser probes share: waiting, finding a server or free port, the test profile, sending a
 * chat message, and counting failed checks.
 */
'use strict';

const net = require('net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `url` answers (a 404 counts: the server is up, the route is not). */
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

/** Whether nothing uses `port`. A probe must not drive a server it did not start. */
function isPortFree(port) {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.once('listening', () => probe.close(() => resolve(true)));
        probe.listen(port, '127.0.0.1');
    });
}

/** The journal fixture row the card probes seed: a settled trade with the
 *  analysis shape the journal renders. */
function probeTradeRow(id, minsAgo, outcome, tradeType, direction, coin) {
    return {
        id,
        outcome,
        tradeType,
        timestamp: new Date(Date.now() - minsAgo * 60000).toISOString(),
        leverage: 10,
        analysis: {
            direction, confidence: 'High', coinName: coin,
            entryPoints: [{ price: '84210.5', description: 'reclaim' }],
            stopLoss: '83100', takeProfit: [{ price: '87900' }],
            probability: 62, reasoning: 'Holding above the 200-EMA into thin sell-side.',
            marketConditions: {}, activeStrategies: [], validationWarnings: [],
        },
    };
}

/**
 * Seed the "Probe User" profile, and the providers when given. The app must be closed while this writes, or its own
 * save would overwrite it. So pass a URL without the app, such as `favicon.ico`.
 * @param {import('@playwright/test').Page} page
 * @param {{ url: string, tradeLog?: unknown[], providerConfigs?: unknown[] }} opts
 */
async function seedProfile(page, { url, tradeLog = [], providerConfigs = null }) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('august_surface_v1', 'trade');
        sessionStorage.setItem('activeUsername', 'Probe User');
    });
    await page.evaluate(async ({ tradeLog, providerConfigs }) => {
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
        const tx = db.transaction('userProfiles', 'readwrite');
        tx.objectStore('userProfiles').put({
            username: 'Probe User',
            conversations: [],
            tradeLog,
            tradeSummaries: [],
            finalTradeSummary: null,
            settings: { activeFrameworks: [] },
        });
        await new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
        if (providerConfigs) {
            localStorage.setItem('provider_configs_v1', JSON.stringify(providerConfigs));
        }
    }, { tradeLog, providerConfigs });
}

/** Wait until the dock composer holds text and its Send button is live. */
async function waitForComposerReady(page, timeoutMs = 30000) {
    await page.waitForFunction(() => {
        const ta = document.querySelector('textarea');
        if (!ta || ta.disabled) return false;
        return [...document.querySelectorAll('button')].some((b) => !b.disabled && /send/i.test(
            `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`,
        ));
    }, null, { timeout: timeoutMs });
}

/** Send a chat message as a person would. `beforeSend` can scroll a long chat first. */
async function sendInDock(page, text, { beforeSend } = {}) {
    if (beforeSend) await beforeSend();
    await waitForComposerReady(page);
    const sent = await page.evaluate((needle) => {
        const ta = document.querySelector('textarea');
        if (!ta || ta.disabled) return 'no composer';
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
            .set.call(ta, needle);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const btn = [...document.querySelectorAll('button')].find((b) => /send/i.test(
            `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`,
        ));
        if (!btn) return 'no send button';
        if (btn.disabled) return 'send disabled';
        btn.click();
        return 'clicked';
    }, text);
    if (sent !== 'clicked') throw new Error(`send failed: ${sent}`);
}

/** The tally every probe's checks feed: `check` logs each line and collects
 *  the failures the caller reports at the end. */
function createCheckHarness() {
    const failures = [];
    const check = (name, ok, detail) => {
        if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
        console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` (${detail})` : ''}`);
    };
    return { failures, check };
}

module.exports = {
    sleep,
    waitForServer,
    isPortFree,
    probeTradeRow,
    seedProfile,
    waitForComposerReady,
    sendInDock,
    createCheckHarness,
};
