/**
 * surface-probe: what surface-census and surface-shots share: starting vite and the mock provider, the "Probe User"
 * profile, opening the app and switching pages.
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

/** One saved chat: a question and the mock's answer. `extra` adds fields to the answer. */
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

/** Start vite (unless a live server is given) and the mock provider. `up` is false when one never answered. */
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

/** Click the button of a page. Returns false when it is not there. */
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
 * Seed the "Probe User" profile: the mock provider, journal rows and one chat. `memoryFiles` adds notebook files, and
 * `empty` leaves out the chat.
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
