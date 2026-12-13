/**
 * surface-probe — the scaffold surface-census and surface-shots share: the
 * vite + mock pair and its wait, the seeded "Probe User" profile, the shell
 * boot, and the title-bar switch press.
 *
 * WHY THIS EXISTS. Both instruments carried their own copy of the same
 * spawn/wait/seed/boot/switch scaffold. Two copies drift: a seed that gains a
 * store in one probe and not the other makes them disagree about the same app
 * for reasons that are not the app.
 *
 * What genuinely differs stays a caller decision: the census measures and the
 * shots photograph, the shots seed a skill file and an optional empty state,
 * and the shots' settings-section navigation is not the census's switch. The
 * generic pieces (sleep, the server wait, the journal row) come from
 * probe-helpers, not a second copy.
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const { sleep, waitForServer, probeTradeRow } = require('./probe-helpers.cjs');

const ROOT = path.join(__dirname, '..');
const ARTIFACTS = path.join(ROOT, '.probe-artifacts');

/** The nav label → surface id map the title-bar switch is pressed by. */
const SWITCH_ID = {
    Analyze: 'trade', Journal: 'journal', Agents: 'agents',
    Learning: 'learn', Skills: 'skills', Memory: 'memory',
};

/** The mock analysis shape every surface fixture carries. */
function probeAnalysis(over) {
    return {
        direction: 'Long', confidence: 'High', coinName: 'BTCUSDT',
        entryPoints: [{ price: '84210.5', description: 'reclaim' }],
        stopLoss: '83100', takeProfit: [{ price: '87900' }], probability: 62,
        reasoning: 'Holding above the 200-EMA into thin sell-side.',
        marketConditions: {}, activeStrategies: [], validationWarnings: [], ...over,
    };
}

/** The four settled journal rows both instruments render. */
function probeTradeLog() {
    return [
        probeTradeRow('t1', 300, 'WIN', 'scalp', 'Long', 'BTCUSDT'),
        probeTradeRow('t2', 280, 'LOSS', 'scalp', 'Short', 'BTCUSDT'),
        probeTradeRow('t3', 260, 'WIN', 'swing', 'Long', 'ETHUSDT'),
        probeTradeRow('t4', 240, 'ENTRY_NOT_HIT', 'swing', 'Short', 'SOLUSDT'),
    ];
}

/** One seeded conversation: a user question and the mock's answered verdict.
 *  `extra` merges into the AI row (the shots' thought process and run stats). */
function probeConversation({ id, title, extra = {} }) {
    const now = Date.now();
    return {
        id, timestamp: now - 600000, title,
        messages: [
            {
                id: 'm1', role: 'user', text: 'What is the bias here?',
                createdAt: new Date(now - 120000).toISOString(),
            },
            {
                id: 'm2', role: 'ai', text: 'Long bias into the reclaim, stop below the shelf.',
                createdAt: new Date(now - 110000).toISOString(),
                modelsUsed: { mock: 'mock-mini' }, analysis: probeAnalysis({}), ...extra,
            },
        ],
    };
}

/** Spawn vite (unless attaching to a live server) and the mock provider, then
 *  wait for both. `up` is false when either never answered. */
async function startProbeServers({ port, mockPort, liveBase = null }) {
    const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const server = liveBase ? null : spawn(
        process.execPath, [viteBin, '--port', String(port), '--strictPort'],
        { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const mock = spawn(
        process.execPath, [path.join(ROOT, 'scripts', 'mock-provider.cjs'), String(mockPort)],
        { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const base = liveBase || `http://127.0.0.1:${port}`;
    const up = await waitForServer(base) && await waitForServer(`http://127.0.0.1:${mockPort}/models`);
    return {
        base,
        up,
        stop() { if (server) server.kill(); mock.kill(); },
    };
}

/** A 1440×900 page; `onPageError` receives every pageerror. */
async function createProbePage(browser, onPageError) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    if (onPageError) page.on('pageerror', onPageError);
    return page;
}

/** Navigate to the shell and wait until it has mounted: splash gone, the
 *  title-bar switch is up. */
async function bootProbePage(page, base) {
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
    await page.waitForSelector('[data-testid^="surface-switch-"]', { timeout: 25000 });
}

/** Press the title-bar switch for a surface id. Returns false when it is not
 *  mounted, so a caller never measures whatever happened to be open. */
async function clickSurfaceSwitch(page, id) {
    return page.evaluate((surfaceId) => {
        const PILL = { trade: 'layout-pill-desk', agents: 'layout-pill-chat' };
        const hit = document.querySelector(`[data-testid="${PILL[surfaceId] || `surface-switch-${surfaceId}`}"]`);
        if (!hit) return false;
        hit.click();
        return true;
    }, id);
}

/**
 * Seed the "Probe User" profile the surface instruments render: storage + the
 * mock provider, then the journal rows and one conversation.
 *
 * `memoryFiles` seeds the notebook store (the shots' skill catalog);
 * `empty` leaves the profile with no conversation (the shots' empty state).
 */
async function seedSurface(page, { base, mockPort, conversation, memoryFiles = null, empty = false }) {
    await page.goto(`${base}/favicon.ico`, { waitUntil: 'domcontentloaded' });
    await page.evaluate((files) => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('august_surface_v1', 'trade');
        sessionStorage.setItem('activeUsername', 'Probe User');
        if (files) localStorage.setItem('memory_files_v1_Probe User', JSON.stringify(files));
    }, memoryFiles);
    await page.evaluate(async (port) => {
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
            username: 'Probe User', conversations: [], tradeLog: [],
            tradeSummaries: [], finalTradeSummary: null, settings: { activeFrameworks: [] },
        });
        await new Promise((resolve) => { tx.oncomplete = () => resolve(); });
        db.close();
        localStorage.setItem('provider_configs_v1', JSON.stringify([{
            id: 'mock', name: 'Mock', apiKey: 'mock-key',
            baseUrl: `http://127.0.0.1:${port}/v1`, apiFormat: 'chat_completions',
            isEnabled: true, isBuiltIn: false, models: ['mock-mini'], selectedModel: 'mock-mini',
        }]));
    }, mockPort);
    await page.evaluate(async ({ conversation: conv, empty: isEmpty, tradeLog }) => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('FuturesAI-DB', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const store = db.transaction('userProfiles', 'readwrite').objectStore('userProfiles');
        const cur = await new Promise((resolve) => {
            const g = store.get('Probe User'); g.onsuccess = () => resolve(g.result); g.onerror = () => resolve(null);
        });
        store.put({
            ...(cur || { username: 'Probe User' }),
            conversations: isEmpty ? [] : [conv],
            lastActiveConversationId: isEmpty ? null : conv.id,
            tradeLog,
            tradeSummaries: [], finalTradeSummary: null,
            settings: { activeFrameworks: [] },
        });
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        db.close();
    }, { conversation, empty, tradeLog: probeTradeLog() });
}

module.exports = {
    ROOT,
    ARTIFACTS,
    SWITCH_ID,
    sleep,
    probeAnalysis,
    probeConversation,
    startProbeServers,
    createProbePage,
    bootProbePage,
    clickSurfaceSwitch,
    seedSurface,
};
