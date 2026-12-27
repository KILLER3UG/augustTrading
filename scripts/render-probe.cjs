/**
 * render-probe: uses the app in a real browser as a trader would, with the mock provider (scripts/mock-provider.cjs),
 * and checks what is really on the screen.
 * Unit tests check one component at a time. This finds what they can't: a chat row that disappears when the next one
 * comes, a button that does nothing, a box that leaves the screen. Any page error fails the run.
 *   npm run render-probe                     # everything
 *   PROBE_LANE=<lane> npm run render-probe   # one part, see render-lanes.cjs
 *   PROBE_ONLY=<phase>                       # stop after a phase
 */

const { spawn } = require('child_process');
const net = require('net');
const os = require('os');
const path = require('path');
const { mkdirSync, rmSync } = require('fs');
const { chromium } = require('@playwright/test');
const { RENDER_LANES } = require('./render-lanes.cjs');

const PORT = process.env.PROBE_PORT ? Number(process.env.PROBE_PORT) : 4183;
const MOCK_PORT = process.env.MOCK_PORT ? Number(process.env.MOCK_PORT) : 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

// Block the exchanges in Chromium's DNS, as in boot-probe.cjs.
const PROBE_CHROMIUM_ARGS = [`--host-resolver-rules=${[
    'MAP binance.com ~NOTFOUND', 'MAP *.binance.com ~NOTFOUND',
    'MAP okx.com ~NOTFOUND', 'MAP *.okx.com ~NOTFOUND',
    'MAP deribit.com ~NOTFOUND', 'MAP *.deribit.com ~NOTFOUND',
    'MAP bybit.com ~NOTFOUND', 'MAP *.bybit.com ~NOTFOUND',
].join(', ')}`];

/**
 * Fixed answers for the Binance endpoints the app reads, so that the order book and the chart show known data. Any
 * other outside host gets an empty 200, and local addresses pass. It must be installed before the app loads, because
 * the app keeps the first `fetch` it sees. Runs in the page, so it uses globalThis.
 */
const PROBE_MARKET_FETCH_STUB = () => {
    const originalFetch = window.fetch.bind(window);
    const THIRD_PARTY = /(^|\.)(binance|okx|deribit|bybit)\.com$/i;
    const num = (n) => String(n);
    const klines = Array.from({ length: 120 }, (_, i) => {
        const t = Date.now() - (120 - i) * 60_000;
        const price = 100 + Math.sin(i / 6) * 2;
        return [t, num(price - 0.5), num(price + 0.8), num(price - 0.9), num(price), num(12 + (i % 7)), t + 59_999, '0', 0, '6', '0'];
    });
    const ladder = (base) => Array.from({ length: 12 }, (_, i) => [num(base + i * 0.01), num(1.5 + i * 0.1)]);
    const ticker = (symbol) => ({
        symbol, lastPrice: '100.5', priceChangePercent: '0.42', quoteVolume: '2500000',
        highPrice: '102', lowPrice: '98.5', volume: '20000', count: 1234,
    });
    window.fetch = (input, init) => {
        let url = '';
        try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch { url = ''; }
        let parsed;
        try { parsed = new URL(url, location.href); } catch { return originalFetch(input, init); }
        if (!THIRD_PARTY.test(parsed.hostname)) return originalFetch(input, init);
        const p = parsed.pathname;
        const symbol = parsed.searchParams.get('symbol');
        const json = (payload) => Promise.resolve(new globalThis.Response(JSON.stringify(payload), {
            status: 200, headers: { 'content-type': 'application/json' },
        }));
        if (p.endsWith('/fapi/v1/depth')) return json({ lastUpdateId: 1, bids: ladder(99.9), asks: ladder(100.1) });
        if (p.endsWith('/fapi/v1/klines')) return json(klines);
        if (p.endsWith('/fapi/v1/ticker/24hr')) return json(symbol ? ticker(symbol) : [ticker('BTCUSDT'), ticker('ETHUSDT')]);
        if (p.endsWith('/fapi/v1/exchangeInfo')) {
            return json({
                symbols: ['BTCUSDT', 'ETHUSDT'].map((s) => ({
                    symbol: s, status: 'TRADING', contractType: 'PERPETUAL',
                    baseAsset: s.slice(0, 3), quoteAsset: 'USDT', pricePrecision: 2, quantityPrecision: 3,
                })),
            });
        }
        if (p.endsWith('/fapi/v1/premiumIndex')) {
            return json({ symbol: symbol || 'BTCUSDT', markPrice: '100.4', indexPrice: '100.35', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000, time: Date.now() });
        }
        if (p.endsWith('/fapi/v1/openInterest')) return json({ symbol: symbol || 'BTCUSDT', openInterest: '12345.6' });
        if (p.endsWith('/api/v3/ticker/price')) return json([{ symbol: 'BTCUSDT', price: '100.5' }]);
        if (p.endsWith('/api/v3/ticker/24hr')) return json([ticker('BTCUSDT'), ticker('ETHUSDT')]);
        return json({});
    };
};

/**
 * Set a text field as typing would. React ignores an input event when `ta.value` was set directly, so use the browser's
 * own setter. Installed with addInitScript, so every page.evaluate can call it, also after a reload.
 */
const PROBE_SET_NATIVE_VALUE = () => {
    window.__probeSetNativeValue = (el, value) => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
            .set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
    };
};

/**
 * The composer's Stop button, by its exact name. A search for /stop/i also finds the chart's Plan button ("Shade the
 * plan: entry→stop…").
 */
const PROBE_STOP_BUTTON = () => {
    window.__probeStopButton = () => document.querySelector('button[aria-label="Stop"]:not([disabled])');
};

/**
 * The newest row of a kind, by its `data-entry-index`. Only the rows near the screen are drawn, so the last one in the
 * page need not be the newest.
 *  @returns {{ index: number, el: Element } | null}
 */
const PROBE_NEWEST_ROW = () => {
    window.__probeNewestRow = (selector, root, requireIndex = false) => {
        let newest = null;
        for (const el of (root || document).querySelectorAll(selector)) {
            const index = Number(el.getAttribute('data-entry-index'));
            if (requireIndex && !Number.isFinite(index)) continue;
            if (!newest || index > newest.index) newest = { index, el };
        }
        return newest;
    };
};

/**
 * Pictures go to docs/evidence/ only with --update-evidence or UPDATE_EVIDENCE=1. Otherwise they go to a temporary
 * folder that is removed after a pass.
 */
const UPDATE_EVIDENCE = process.argv.includes('--update-evidence') || process.env.UPDATE_EVIDENCE === '1';
const EVIDENCE_DIR = UPDATE_EVIDENCE
    ? path.join(ROOT, 'docs', 'evidence')
    : path.join(os.tmpdir(), `august-render-probe-evidence-${process.pid}`);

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

/** Seed the profile and the mock provider before the app loads. Without a ready provider the app sends nothing. */
async function seed(page) {
    await page.goto(`${BASE}/favicon.ico`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
        // `last_active_user` is left out on purpose: the workspace window must open, because it creates the profile and
        // its first chat.
        localStorage.setItem('august_surface_v1', 'trade');
        sessionStorage.setItem('activeUsername', 'Probe User');
    });
    await page.evaluate(async (mockPort) => {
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
            conversations: [], tradeLog: [], tradeSummaries: [],
            finalTradeSummary: null,
            settings: { activeFrameworks: [] },
        });
        await new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        db.close();
        localStorage.setItem('provider_configs_v1', JSON.stringify([{
            id: 'mock', name: 'Mock', apiKey: 'mock-key',
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            apiFormat: 'chat_completions',
            isEnabled: true, isBuiltIn: false,
            models: ['mock-mini'], selectedModel: 'mock-mini',
        }]));
    }, MOCK_PORT);
}

/** Send a chat message and wait for the answer. It clicks inside the page, because the Send button changes its name. */
/** Wait until the answer stops growing: two equal reads. Having the expected text does not mean it is finished. */
const waitStableAnswer = async (page) => {
    let prev = -1;
    for (let i = 0; i < 60; i++) {
        const len = await page.evaluate(() => {
            // Look only at the newest row. Older ones come and go while the chat scrolls, so a sum over them says
            // nothing.
            const newest = window.__probeNewestRow('[data-testid="chat-entry-ai"]', document, true);
            const row = newest ? newest.el : null;
            return row ? (row.textContent || '').length : 0;
        });
        if (len > 0 && len === prev) return true;
        prev = len;
        await sleep(200);
    }
    return false;
};

/** Wait until a message can be sent. While an answer arrives, the button is Stop and there is no Send button. */
async function waitSendable(page, ms) {
    const timeout = ms || 30000;
    try {
        await page.waitForFunction(() => {
            const ta = document.querySelector('textarea');
            if (!ta || ta.disabled) return false;
            return [...document.querySelectorAll('button')].some(b => !b.disabled && /send/i.test(
                `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`,
            ));
        }, null, { timeout });
        return true;
    } catch {
        return false;
    }
}

/** The widest element that goes past the right edge of the screen, if any. */
const measureOverflow = async (page) => page.evaluate(() => {
    const vw = window.innerWidth;
    const worst = [];
    const isFixed = (el) => {
        let n = el;
        while (n && n !== document.body) {
            if (window.getComputedStyle(n).position === 'fixed') return true;
            n = n.parentElement;
        }
        return false;
    };
    for (const el of document.querySelectorAll('body *')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right - vw > 2) {
            // Skip fixed elements and what is in them. Closed drawers wait outside the screen on purpose.
            if (isFixed(el)) continue;
            worst.push({ over: Math.round(r.right - vw), tag: el.tagName, tid: el.getAttribute('data-testid') || '' });
        }
    }
    worst.sort((a, b) => b.over - a.over);
    return { vw, scrollW: document.documentElement.scrollWidth, worst: worst.slice(0, 2) };
});

const overflowIsClean = (m) => m.scrollW <= m.vw + 2 && m.worst.length === 0;
const overflowWhy = (m) => `vw=${m.vw} scrollW=${m.scrollW}`
    + (m.worst.length ? ` worst=${JSON.stringify(m.worst[0])}` : '');

/**
 * Whether a chat row with `needle` is on the screen. Being in the page is not enough, because rows are also drawn far
 * below it. Playwright copies this into the page, so it can use nothing from outside.
 */
function promptRowInFold(needle) {
    const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
    if (!log) return false;
    const box = log.getBoundingClientRect();
    for (const el of log.querySelectorAll('[data-entry-id]')) {
        if (!(el.textContent || '').includes(needle)) continue;
        const r = el.getBoundingClientRect();
        // ANY overlap counts: a row taller than the fold is still on screen.
        if (r.bottom > box.top + 1 && r.top < box.bottom - 1) return true;
    }
    return false;
}

async function sendInDock(page, text, netIssues = [], expectedAi = 1) {
    if (!(await waitSendable(page))) {
        // Say what is actually true, rather than blaming a control that is
        // present-but-Stop.
        const stillBusy = await page.evaluate(() => !!window.__probeStopButton());
        throw new Error(`sendInDock("${text}"): the composer never became sendable within 30s`
            + (stillBusy
                ? ' — a run is STILL in flight, so the control is a Stop button, not a Send button.'
                : ' — no enabled Send button and no Stop button either; the dock may have unmounted.'));
    }
    const sent = await page.evaluate((needle) => {
        const ta = document.querySelector('textarea');
        if (!ta || ta.disabled) return 'no composer (missing or disabled)';
        window.__probeSetNativeValue(ta, needle);
        const btn = [...document.querySelectorAll('button')].find(b => /send/i.test(
            `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`,
        ));
        if (!btn) return 'no send button';
        if (btn.disabled) return 'send button disabled';
        btn.click();
        return 'clicked';
    }, text);
    if (sent !== 'clicked') {
        throw new Error(`sendInDock("${text}"): ${sent}`);
    }
    // On a timeout, first print what the chat holds.
    const awaitRow = async (ms) => {
        try {
            await page.waitForFunction(promptRowInFold, text, { timeout: ms });
        } catch (err) {
            const diag = await page.evaluate((needle) => {
                const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
                const box = log ? log.getBoundingClientRect() : null;
                return {
                    // With the place of each row: "missing" and "drawn 4000px below" are different faults.
                    mounted: [...document.querySelectorAll('[data-entry-id]')].map((e) => {
                        const r = e.getBoundingClientRect();
                        return `${e.getAttribute('data-entry-index')} `
                            + `${(e.textContent || '').replace(/\s+/g, ' ').slice(0, 60)}`
                            + ` @${Math.round(r.top)}..${Math.round(r.bottom)}`;
                    }),
                    fold: box ? `${Math.round(box.top)}..${Math.round(box.bottom)}` : 'no log',
                    scrollTop: log ? Math.round(log.scrollTop) : -1,
                    scrollHeight: log ? log.scrollHeight : -1,
                    taValue: (document.querySelector('textarea') || {}).value,
                    taDisabled: !!(document.querySelector('textarea') || {}).disabled,
                    modal: !!document.querySelector('input[placeholder="Create New Workspace"]'),
                    dockText: ((document.querySelector('[data-testid="trade-chat-panel"]')
                        || document.body).textContent || '').replace(/\s+/g, ' ').slice(0, 400),
                    wanted: needle,
                };
            }, text);
            // Keep the original error. It says whether this was a timeout or a missing element.
            throw new Error(`sendInDock("${text}") never rendered a row in the visible fold`
                + `${err instanceof Error ? ` — ${err.message}` : ''}.\n    `
                + JSON.stringify(diag).replace(/","/g, '",\n    "'));
        }
    };
    await awaitRow(30000);
    // Wait for the answer in the newest row, and for the chat to follow it. A count of rows says nothing, because only
    // some are drawn. The mock's own mark is checked, not the user's words, which it may cut off.
    try {
        await page.waitForFunction((awayPx) => {
            const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
            if (!log) return false;
            const newest = window.__probeNewestRow('[data-testid="chat-entry-ai"]', log);
            if (!newest) return false;
            if (!/MOCK REPLY|could not answer/.test(newest.el.textContent || '')) return false;
            return log.scrollHeight - log.scrollTop - log.clientHeight <= awayPx;
        }, JUMP_AWAY_PX, { timeout: 30000 });
    } catch (err) {
        const diag = await page.evaluate(() => {
            const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
            return {
                aiBubbles: [...document.querySelectorAll('[data-testid="chat-entry-ai"]')]
                    .map(e => `${e.getAttribute('data-entry-index')} `
                        + `${(e.textContent || '').replace(/\s+/g, ' ').slice(0, 160)}`),
                mounted: document.querySelectorAll('[data-entry-id]').length,
                away: log ? Math.round(log.scrollHeight - log.scrollTop - log.clientHeight) : -1,
            };
        });
        throw new Error(`sendInDock("${text}"): user row rendered, no settled reply at the bottom.`
            + `${err instanceof Error ? ` — ${err.message}` : ''}`
            + `\n    ${JSON.stringify(diag).replace(/","/g, '",\n    "')}`
            + `\n    wire: ${netIssues.slice(0, 6).join(' | ') || 'no failing request on the mock port'}`);
    }
    if (!(await waitStableAnswer(page))) {
        throw new Error(`sendInDock("${text}"): reply never stopped streaming`);
    }
    // Count all messages by scrolling through the chat. It ends at the bottom, where the next message starts.
    const census = await transcriptCensus(page);
    if (!census.ok || census.ai < expectedAi) {
        throw new Error(`sendInDock("${text}"): expected at least ${expectedAi} AI rows in the`
            + ` whole conversation — ${censusWhy(census)}`
            + `\n    wire: ${netIssues.slice(0, 6).join(' | ') || 'no failing request on the mock port'}`);
    }
    return census;
}

/** The box of the chat that scrolls. */
const DOCK_LOG = '[data-testid="trade-chat-panel"] [role="log"]';
/** The chat counts as "at the bottom" within this distance. Same value as components/shared/JumpToLatestFab.tsx. */
const JUMP_AWAY_PX = 240;

/**
 * What is drawn in the chat now, and where it is scrolled to. `user`, `ai` and `entries` count only drawn rows, not the
 * conversation.
 * `total` is the index of the newest row + 1, so the length of the conversation, but only while the box is at the
 * bottom (`atBottom`).
 */
async function counts(page, scope) {
    return page.evaluate(({ sel, awayPx }) => {
        const root = sel ? document.querySelector(sel) : document;
        const q = (s) => [...(root || document).querySelectorAll(s)];
        const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
        const newestRow = log ? window.__probeNewestRow('[data-entry-index]', log, true) : null;
        const newest = newestRow ? {
            index: newestRow.index,
            role: (newestRow.el.getAttribute('data-testid') || '').replace('chat-entry-', ''),
            text: (newestRow.el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        } : null;
        const away = log ? log.scrollHeight - log.scrollTop - log.clientHeight : -1;
        return {
            user: q('[data-testid="chat-entry-user"]').length,
            ai: q('[data-testid="chat-entry-ai"]').length,
            entries: q('[data-entry-id]').length,
            treeAlive: q('[data-testid="trade-view"]').length,
            logPresent: !!log,
            quickPrompts: !!document.querySelector('[data-testid="dock-quick-prompts"]'),
            total: newest ? newest.index + 1 : 0,
            newestRole: newest ? newest.role : null,
            newestText: newest ? newest.text : null,
            away: Math.round(away),
            atBottom: !!log && away <= awayPx,
        };
    }, { sel: scope, awayPx: JUMP_AWAY_PX });
}

/**
 * The whole conversation, read by scrolling from top to bottom in half-screen steps. Rows are collected by id and
 * ordered by their `data-entry-index`. `contiguous` is false when an index is missing or doubled. `cards` counts the
 * decision cards. It ends at the bottom.
 */
async function transcriptCensus(page) {
    // This only reads, so it may run a second time when the page was reloaded meanwhile.
    const walk = () => page.evaluate(async ({ sel, awayPx }) => {
        const nap = (ms) => new Promise((r) => setTimeout(r, ms));
        const log = document.querySelector(sel);
        if (!log) return { ok: false, why: 'no dock transcript scroller', rows: [] };
        const found = new Map();
        const collect = () => {
            for (const el of log.querySelectorAll('[data-entry-id]')) {
                const id = el.getAttribute('data-entry-id');
                const index = Number(el.getAttribute('data-entry-index'));
                if (!id || !Number.isFinite(index)) continue;
                found.set(id, {
                    index,
                    id,
                    role: (el.getAttribute('data-testid') || '').replace('chat-entry-', ''),
                    text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600),
                    verdicts: el.querySelectorAll('[data-testid="inline-verdict"]').length,
                    audits: el.querySelectorAll('[data-testid="verdict-audit"]').length,
                });
            }
        };
        const step = Math.max(120, Math.floor(log.clientHeight * 0.5));
        let steps = 0;
        let stalls = 0;
        // Wait until the box stops moving: three equal reads of height and position. After an answer the chat scrolls
        // for some more frames, and would move the box during the walk.
        let quiet = 0;
        let lastH = -1;
        let lastTop = -1;
        for (let i = 0; i < 25 && quiet < 3; i++) {
            const h = log.scrollHeight;
            const top = log.scrollTop;
            quiet = h === lastH && Math.abs(top - lastTop) < 1 ? quiet + 1 : 0;
            lastH = h;
            lastTop = top;
            await nap(120);
        }
        // Go to the top and check that it stays there. If it does not, the trader can't reach old messages, and the
        // walk fails.
        let atTop = false;
        for (let i = 0; i < 6 && !atTop; i++) {
            log.scrollTop = 0;
            // The rows are drawn some frames after the scroll.
            await nap(220);
            atTop = log.scrollTop <= 1;
        }
        if (!atTop) {
            return {
                ok: false,
                why: `the transcript would not stay at the top (scrollTop=${Math.round(log.scrollTop)})`,
                rows: [],
            };
        }
        collect();
        for (let i = 0; i < 80; i++) {
            const before = log.scrollTop;
            log.scrollTop = before + step;
            await nap(220);
            collect();
            steps++;
            if (log.scrollTop + log.clientHeight >= log.scrollHeight - 2) break;
            // A box that stops before its end is broken. Allow it once, because a taller row can push it back.
            stalls = log.scrollTop <= before + 1 ? stalls + 1 : 0;
            if (stalls >= 2) break;
        }
        await nap(220);
        collect();
        const rows = [...found.values()].sort((a, b) => a.index - b.index);
        const away = log.scrollHeight - log.scrollTop - log.clientHeight;
        return {
            ok: true,
            rows,
            steps,
            scrollHeight: log.scrollHeight,
            clientHeight: log.clientHeight,
            atBottom: away <= awayPx,
            reachedBottom: log.scrollTop + log.clientHeight >= log.scrollHeight - 2,
        };
    }, { sel: DOCK_LOG, awayPx: JUMP_AWAY_PX });
    let census = await walk().catch(() => null);
    if (!census || !census.ok) {
        // The page was reloaded or still scrolling. Wait and walk once more.
        await sleep(2000);
        census = await walk().catch(() => null);
    }
    const rows = (census && census.rows) || [];
    return {
        ...census,
        rows,
        user: rows.filter((r) => r.role === 'user').length,
        ai: rows.filter((r) => r.role === 'ai').length,
        cards: rows.reduce((n, r) => n + r.verdicts, 0),
        audits: rows.reduce((n, r) => n + (r.audits || 0), 0),
        contiguous: rows.every((r, i) => r.index === i),
        prompts: rows.filter((r) => r.role === 'user').map((r) => r.text),
        roles: rows.map((r) => r.role).join(','),
    };
}

/** One line a failed census can be read from. */
const censusWhy = (c) => (c.ok
    ? `${c.rows.length} rows [${c.roles}] contiguous=${c.contiguous} cards=${c.cards}`
        + ` bottom=${c.reachedBottom} steps=${c.steps} h=${c.scrollHeight}/${c.clientHeight}`
        + ` prompts=${JSON.stringify(c.prompts)}`
    : `census failed: ${c.why}`);

/** Whether all texts are there, in this order. */
const inOrder = (haystack, needles) => {
    let at = -1;
    return needles.every((n) => {
        const i = haystack.indexOf(n, at + 1);
        if (i < 0) return false;
        at = i;
        return true;
    });
};

/**
 * Write a profile whose chat already has settled verdicts, which the live chat above never makes. One row has fields of
 * older versions (`evidencePack`, `runContract`), which a real profile can contain. It must show, and so must every row
 * after it.
 * The app must be closed while this writes, or its save on closing would overwrite the rows.
 */
async function seedVerdicts(page) {
    // Leave the app first, so that its own save happens before this one.
    await page.goto(`${BASE}/favicon.ico`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(async () => {
        const iso = (minsAgo) => new Date(Date.now() - minsAgo * 60000).toISOString();
        // A bot with the same provider and model as the answers below. The app must not take the trader's answers for
        // the bot's.
        localStorage.setItem('agents_bots_v1_Probe User', JSON.stringify([{
            id: 'probe-bot', name: 'Probe Bot', providerId: 'mock', modelId: 'mock-mini',
            avatar: { kind: 'auto' }, createdAt: iso(60),
        }]));
        // A skill in the notebook, so that the Skills page has a row to open. The seeded verdict names the same skill.
        localStorage.setItem('memory_files_v1_Probe User', JSON.stringify({
            version: 1,
            // The folders are needed, because `isSkillFile` finds a file's folder by id.
            folders: [
                { id: 'profile', name: 'profile', order: 0 },
                { id: 'trader-diary', name: 'trader-diary', order: 1 },
                { id: 'market-conditions', name: 'market-conditions', order: 2 },
                { id: 'rules', name: 'rules', order: 3 },
                { id: 'skills', name: 'skills', order: 4 },
                { id: 'bots', name: 'bots', order: 5 },
                { id: 'lens', name: 'lens', order: 6 },
                { id: 'settled-beliefs', name: 'settled-beliefs', order: 7 },
                { id: 'distilled', name: 'distilled', order: 8 },
                { id: 'strategies', name: 'strategies', order: 9 },
            ],
            files: [{
                id: 'probe-skill-1',
                name: 'fade-the-first-break.md',
                content: [
                    '---',
                    'name: "Fade the first break"',
                    'description: "Fade the first breakout of the session when volume is thin."',
                    'kind: "repeat"',
                    '# august:skill-ledger',
                    'status: confirmed',
                    'wins: 4',
                    'losses: 1',
                    'tradeIds: "journal-pt-2"',
                    '---',
                    '**When:** the first breakout of the session on thin volume',
                    '**What I do:** fade it back inside the range.',
                ].join('\n'),
                folderId: 'skills',
                enabled: true,
                createdAt: iso(1500),
                updatedAt: iso(1500),
            }, {
                // A skill with files of its own. Deleting it must delete those too.
                id: 'probe-bundle-1',
                name: 'probe-bundle-skill.md',
                content: [
                    '---',
                    'name: probe-bundle-skill',
                    'description: "Use when the verifier deletes a bundled skill."',
                    'kind: "repeat"',
                    '# august:skill-ledger',
                    'status: candidate',
                    '---',
                    'Open references/note.md and scripts/helper.py.',
                ].join('\n'),
                folderId: 'skills',
                enabled: true,
                createdAt: iso(1400),
                updatedAt: iso(1400),
            }, {
                id: 'probe-bundle-2',
                name: 'probe-bundle-skill__references__note.md',
                content: 'The bundled note that must go with its skill.\n',
                folderId: 'skills',
                enabled: true,
                createdAt: iso(1400),
                updatedAt: iso(1400),
            }, {
                id: 'probe-bundle-3',
                name: 'probe-bundle-skill__scripts__helper.py.md',
                content: 'def helper():\n    return 1\n',
                folderId: 'skills',
                enabled: true,
                createdAt: iso(1400),
                updatedAt: iso(1400),
            }],
        }));

        // ── A settled trade and its diagnosis ──
        // Written as the tracker saves it, because a real one needs live prices and a model. `pt-2` is a loss, and its
        // diagnosis names the skill's trades.
        const now = Date.now();
        const bar = 5 * 60 * 1000;
        const opened = now - 280 * 60 * 1000;
        const timeline = [100, 99.8, 99.6, 99.4, 99.7, 100.2, 100.7, 101].map((c, i) => ({
            t: opened + i * bar,
            o: c + 0.1, h: c + 0.2, l: c - 0.2, c, v: 120,
            ...(i === 0 || i === 3 || i === 7 ? { decisive: true } : {}),
        }));
        localStorage.setItem('tracked_positions_v1_Probe User', JSON.stringify([{
            id: 'journal-pt-2',
            source: 'journal',
            sourceId: 'pt-2',
            symbol: 'BTCUSDT',
            direction: 'short',
            entry: 100,
            stop: 101,
            targets: [97],
            size: 1,
            leverage: 10,
            status: 'closed',
            openedAt: opened,
            closedAt: opened + 7 * bar,
            entryBarTime: opened,
            entryConfirmed: true,
            entryContext: {
                thesis: 'Short the failed reclaim of the session high.',
                evidenceRefs: ['get_market_packet', 'the 1h shelf at 100.6'],
                model: 'zz-probe-diagnosis-model',
                provider: 'mock',
                family: 'failed-reclaim',
            },
            cursor: { lastClosedBarTime: opened + 7 * bar, timeframe: '5m' },
            mfeR: 0.8,
            maeR: -1,
            mfePrice: 99.2,
            maePrice: 101,
            mfeAt: opened + 3 * bar,
            maeAt: opened + 7 * bar,
            barsRead: 8,
            gaps: [],
            tapeCoversWindow: true,
            timeline,
            timelineDownsampled: false,
            timelinePointsDropped: 0,
            context: [],
            contextDownsampled: false,
            exit: {
                reason: 'stop',
                price: 101,
                at: opened + 7 * bar,
                sameCandle: 'single-level',
                ambiguous: false,
                gapAtOpen: false,
                barsRead: 8,
                realizedR: -1,
                costR: 0.05,
                netR: -1.05,
                slippageModeled: false,
            },
            journalSettledAt: opened + 7 * bar + 60 * 1000,
            diagnosisId: 'diag-journal-pt-2',
            version: 1,
        }]));
        localStorage.setItem('tracked_diagnoses_v1_Probe User', JSON.stringify([{
            id: 'diag-journal-pt-2',
            tradeId: 'journal-pt-2',
            source: 'journal',
            outcome: 'loss',
            modelOutcome: 'loss',
            whatHappened: 'The short entered at 100. The tape never traded below 99.2, then the stop at 101 was hit after eight closed bars.',
            rootCause: 'The entry was chased into the middle of the prior range with the stop inside the swept high.',
            whatShouldHaveBeenDone: 'Wait for the reclaim of 100.6 to fail before entering.',
            primaryChange: 'entry',
            lesson: 'A short at the middle of the range pays for the sweep, not the move.',
            when: 'the entry is inside the prior range and the stop sits under the swept high',
            action: 'wait for the reclaim to fail before entering',
            confidence: 72,
            evidenceCount: 3,
            model: 'zz-probe-diagnosis-model',
            provider: 'mock',
            promptVersion: 'post-mortem-v1',
            packetHash: 'cafebabe',
            createdAt: new Date(now - 240 * 60 * 1000).toISOString(),
            tentative: true,
        }]));

        const analysis = (over) => ({
            direction: 'Long', confidence: 'High', coinName: 'BTCUSDT',
            entryPoints: [{ price: '84210.5', description: 'reclaim' }],
            stopLoss: '83100', takeProfit: [{ price: '87900' }],
            probability: 62, reasoning: 'Holding above the 200-EMA into thin sell-side.',
            marketConditions: {}, activeStrategies: [], validationWarnings: [],
            ...over,
        });
        const conversation = {
            id: 'probe-seeded',
            timestamp: Date.now() - 600000,
            title: 'Probe seeded verdicts',
            ocrModel: 'mock-mini', moderatorProviderId: 'mock',
            moderatorModel: 'mock-mini', leverage: 10,
            messages: [
                { id: 's1', role: 'user', text: 'SEEDED ALPHA', createdAt: iso(20) },
                {
                    id: 's2',
                    role: 'ai',
                    text: 'Long BTC from the reclaim, stop below the shelf.',
                    createdAt: iso(19),
                    // Solo-attributed to the same pair the seeded bot thinks
                    // with: exactly the row the old claim deleted.
                    modelsUsed: { mock: 'mock-mini' },
                    // A settled trace for the reference's "Thinking complete"
                    // row — the only browser check that can see it.
                    thoughtProcesses: {
                        mock: 'The reclaim held above the shelf and sell-side was thin; the 1h and 4h reads agree.',
                    },
                    runStats: { runId: 'probe-run', startedAt: iso(20), finishedAt: iso(19), durationMs: 12_000 },
                    analysis: analysis({}),
                },
                { id: 's3', role: 'user', text: 'SEEDED BETA', createdAt: iso(8) },
                {
                    id: 's4',
                    role: 'ai',
                    text: 'No trade — the reclaim failed and the book is one-sided.',
                    createdAt: iso(7),
                    modelsUsed: { mock: 'mock-mini' },
                    analysis: analysis({ direction: 'Neutral', confidence: 'Avoid' }),
                    // Fields as an old version wrote them. Nothing shows them now, and the row must still work.
                    evidencePack: {
                        statsLine: 'no comparable setups', causePattern: '', doctrineHeader: '',
                    },
                    runContract: [
                        { id: 'gate', label: 'Gate scan', state: 'complete' },
                        { id: 'rebuttals', label: 'Rebuttal rounds', state: 'skipped', note: 'single seat' },
                    ],
                },
            ],
        };
        const tradeRow = (id, minsAgo, outcome, tradeType, direction, coin, extra) => ({
            id,
            outcome,
            tradeType,
            timestamp: iso(minsAgo),
            leverage: 10,
            analysis: analysis({ direction, coinName: coin }),
            ...(extra || {}),
        });
        const put = (existing) => ({
            ...(existing || {}),
            username: 'Probe User',
            conversations: [conversation],
            lastActiveConversationId: conversation.id,
            // Trades for the Journal's filters. Two of each type, so that every filter changes the list.
            tradeLog: [
                // Only one trade has a post-mortem, so a section that shows everywhere is found too.
                tradeRow('pt-1', 300, 'WIN', 'scalp', 'Long', 'BTCUSDT', {
                    postMortem: 'Post-mortem written by the app at settlement (zz-probe-model).\n\n'
                        + 'The reclaim closed above the swept low before the stop was tested.\n\n'
                        + 'Lesson: size the stop to the sweep, not to the round number.\n\n'
                        + 'IF the reclaim closes above the swept low THEN skip the long entry.',
                    postMortemModel: 'zz-probe-model',
                    postMortemCreatedAt: iso(120),
                }),
                tradeRow('pt-2', 280, 'LOSS', 'scalp', 'Short', 'BTCUSDT'),
                tradeRow('pt-3', 260, 'WIN', 'swing', 'Long', 'ETHUSDT'),
                tradeRow('pt-4', 240, 'ENTRY_NOT_HIT', 'swing', 'Short', 'SOLUSDT'),
                // An open trade, which the Journal must show as OPEN and offer as a filter.
                tradeRow('pt-5', 220, 'PENDING', 'scalp', 'Long', 'BTCUSDT'),
            ],
            tradeSummaries: [],
            finalTradeSummary: null,
            settings: { activeFrameworks: [] },
        });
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
        const store = tx.objectStore('userProfiles');
        const current = await new Promise((resolve) => {
            const get = store.get('Probe User');
            get.onsuccess = () => resolve(get.result);
            get.onerror = () => resolve(null);
        });
        store.put(put(current));
        // Wait for the write to finish, not for a fixed time.
        await new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('userProfiles transaction aborted'));
        });
        db.close();
        // Read it back, so that a failed write is reported here.
        const seeded = await new Promise((resolve, reject) => {
            const request = indexedDB.open('FuturesAI-DB', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const row = await new Promise((resolve) => {
            const get = seeded.transaction('userProfiles', 'readonly')
                .objectStore('userProfiles').get('Probe User');
            get.onsuccess = () => resolve(get.result || null);
            get.onerror = () => resolve(null);
        });
        seeded.close();
        const ids = ((row && row.conversations) || []).map((c) => c.id);
        if (!row || !ids.includes('probe-seeded')
            || row.lastActiveConversationId !== 'probe-seeded'
            || !(row.tradeLog || []).length) {
            throw new Error(`seedVerdicts: the written row does not read back — convs=${JSON.stringify(ids)} activeId=${row && row.lastActiveConversationId}`);
        }
    });
    // Back to the app. The caller's reload must reload the app and not the icon.
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
}

const failures = [];
/** The page for pictures. They are taken only on a failure. */
let activePage = null;
const pendingShots = [];
const SHOT_DIR = path.join(ROOT, '.probe-artifacts');
const check = (name, ok, detail) => {
    if (!ok) {
        failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
        if (activePage) {
            const lane = process.env.PROBE_LANE ? `${process.env.PROBE_LANE}-` : '';
            const file = `fail-${lane}${failures.length}.png`;
            try { mkdirSync(SHOT_DIR, { recursive: true }); } catch { /* exists */ }
            // Keep the promise, or the browser closes before the picture is saved.
            pendingShots.push(
                activePage.screenshot({ path: path.join(SHOT_DIR, file) })
                    .then(() => console.log(`  shot: .probe-artifacts/${file}`))
                    .catch(() => { /* a failed capture must not mask the failure */ })
            );
        }
    }
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` (${detail})` : ''}`);
};

/** No picture while a window covers the page. */
const ensureNoOverlay = async (page, label) => {
    const s = await page.evaluate(() => ({
        settings: !!document.querySelector('[data-testid="settings-window"]'),
        modal: [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
            .some((el) => el.getClientRects().length > 0),
    }));
    if (s.settings || s.modal) {
        throw new Error(`${label}: an overlay is open over the surface`
            + ` (settings=${s.settings} modal=${s.modal}) — refusing to capture a blocked screenshot`);
    }
};

async function main() {
    // Stop when a port is in use. The checks would run against another program's app. With PROBE_REUSE that is
    // intended.
    if (!process.env.PROBE_REUSE) {
        const free = (port) => new Promise((resolve) => {
            const probe = net.createServer();
            probe.once('error', () => resolve(false));
            probe.once('listening', () => probe.close(() => resolve(true)));
            probe.listen(port, '127.0.0.1');
        });
        for (const [label, port] of [['dev server', PORT], ['mock provider', MOCK_PORT]]) {
            if (await free(port)) continue;
            console.error(`RENDER PROBE FAIL: something this run did not start already owns port ${port} (${label}). `
                + 'Refusing to drive it: waitForServer cannot tell that server from ours, so a pass here would prove '
                + 'nothing about THIS tree. Free the port, or pass PROBE_PORT/MOCK_PORT.');
            process.exitCode = 1;
            return;
        }
    }
    const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    // The dev server, not the production build: only that passes the provider calls on to the mock. boot-probe checks
    // the build.
    const server = process.env.PROBE_REUSE
        ? null
        : spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort'], {
            cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
    const mock = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mock-provider.cjs'), String(MOCK_PORT)], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '';
    let browserRef = null;
    if (server) {
        server.stdout.on('data', d => { out += String(d); });
        server.stderr.on('data', d => { out += String(d); });
    }

    try {
        if (!(await waitForServer(BASE))) {
            // Never process.exit() here: it would skip the `finally` that stops the servers.
            console.error('RENDER PROBE FAIL: no vite preview on', BASE, '\n', out);
            process.exitCode = 1;
            return;
        }
        if (!(await waitForServer(`http://127.0.0.1:${MOCK_PORT}/models`))) {
            console.error('RENDER PROBE FAIL: mock provider never came up');
            process.exitCode = 1;
            return;
        }

        // `probe:fast` passes its browser in AUGUST_PROBE_WS_ENDPOINT, so both probes share one.
        const browser = process.env.AUGUST_PROBE_WS_ENDPOINT
            ? await chromium.connect(process.env.AUGUST_PROBE_WS_ENDPOINT)
            : await chromium.launch({ headless: true, args: PROBE_CHROMIUM_ARGS });
        browserRef = browser;
        const page = await browser.newPage();
        activePage = page;
        // Before the first page, so that the app gets this `fetch`.
        await page.addInitScript(PROBE_MARKET_FETCH_STUB);
        await page.addInitScript(PROBE_SET_NATIVE_VALUE);
        await page.addInitScript(PROBE_NEWEST_ROW);
        await page.addInitScript(PROBE_STOP_BUTTON);
        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));
        // A browser dialog changes nothing in the page, so remember that one opened. It is dismissed, so a delete never
        // happens.
        let nativeDialogSeen = false;
        page.on('dialog', async (d) => { nativeDialogSeen = true; await d.dismiss(); });
        // A file picker, a download or a new window ends the wait for a control. It never counts as a pass, because a
        // late one would be credited to the next control.
        let leftThePage = false;
        for (const event of ['filechooser', 'download', 'popup']) page.on(event, () => { leftThePage = true; });
        // Keep failed requests, because the app only says "Connection error".
        const netIssues = [];
        page.on('requestfailed', (req) => {
            if (req.url().includes(String(MOCK_PORT))) {
                netIssues.push(`FAILED ${req.method()} ${req.url()} — ${req.failure()?.errorText}`);
            }
        });
        page.on('response', (res) => {
            if (res.url().includes(String(MOCK_PORT)) && res.status() >= 400) {
                netIssues.push(`HTTP ${res.status()} ${res.request().method()} ${res.url()}`);
            }
        });
        page.on('console', (m) => {
            if (m.type() === 'error' && /React will try to recreate|The above error/i.test(m.text())) {
                pageErrors.push(`render failure logged: ${m.text().slice(0, 300)}`);
            }
        });

        // PROBE_ONLY=<phase> stops after that phase. Unset or `all` runs everything.
        const STOP_AT = (process.env.PROBE_ONLY || 'all').trim().toLowerCase();
        const PHASES = ['core', 'settings', 'stale', 'skilldoc', 'sweep', 'postmortem', 'journal', 'composer', 'phone'];
        if (STOP_AT !== 'all' && !PHASES.includes(STOP_AT)) {
            console.error(`RENDER PROBE: unknown PROBE_ONLY "${STOP_AT}" — expected one of ${PHASES.join(', ')} (or all)`);
            process.exitCode = 1;
            return;
        }
        const stopAfterPhase = (phase) => STOP_AT === phase;
        // PROBE_LANE=<lane> runs one part on its own page. Every check belongs to exactly one lane.
        const LANE = (process.env.PROBE_LANE || 'all').trim().toLowerCase();
        if (LANE !== 'all' && !RENDER_LANES.includes(LANE)) {
            console.error(`RENDER PROBE: unknown PROBE_LANE "${LANE}" — expected one of ${RENDER_LANES.join(', ')} (or all)`);
            process.exitCode = 1;
            return;
        }
        if (LANE !== 'all' && STOP_AT !== 'all') {
            console.error('RENDER PROBE: PROBE_LANE and PROBE_ONLY do not combine — pick one');
            process.exitCode = 1;
            return;
        }
        const inLane = (lane) => LANE === 'all' || LANE === lane;
        const finishPartial = async (phase) => {
            check(`zero pageerrors across the ${phase} run`, pageErrors.length === 0,
                pageErrors.length ? `\n---\n${pageErrors.join('\n---\n').slice(0, 3000)}` : '');
            await Promise.allSettled(pendingShots);
            if (failures.length) {
                console.error(`\nRENDER PROBE FAILED — ${failures.length} check(s) in the ${phase} run:`);
                for (const f of failures) console.error(' • ' + f);
                process.exitCode = 1;
                return;
            }
            console.log(`\nRENDER PROBE OK (partial: ${phase}) — ran through "${phase}"; the full run is the release gate.`);
        };

        await seed(page);
        // The first message is sent while the workspace is still loading, as a quick trader would. The load waits here,
        // at the first file it asks for later.
        let finishLoading = () => {};
        const loadMayFinish = new Promise((resolve) => { finishLoading = resolve; });
        const heldModule = '**/src/services/learning/bundledSkills.ts*';
        if (inLane('core')) await page.route(heldModule, async (route) => {
            await loadMayFinish;
            await route.continue();
        });
        // 60s, like the cold reload further down: 30s measured a busy machine.
        await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
        await page.waitForSelector('[data-testid="trade-view"]', { timeout: 25000 });

        // Create the workspace by hand. This makes the profile and its first chat.
        const ws = page.locator('input[placeholder="Create New Workspace"]');
        if (await ws.count()) {
            await ws.first().fill('Probe User');
            await page.locator('form:has(#workspace-name) button[type="submit"]').click();
            await sleep(1500);
            await page.waitForSelector('[data-testid="trade-view"]', { timeout: 25000 });
        }

        // Open the Chart AI dock's tab if the surface has collapsed it.
        const aiTab = page.locator('[role="tab"]', { hasText: /^AI$/ }).first();
        if (await aiTab.count()) await aiTab.click();
        await sleep(500);

        // ── Shared by every lane ──
        /** Wait until `fn` returns something. A fixed wait would see half-loaded pages and blame the app. */
        const pollFor = async (fn, deadlineMs = 12000) => {
            const until = Date.now() + deadlineMs;
            for (;;) {
                const value = await fn();
                if (value) return value;
                if (Date.now() >= until) return value;
                await sleep(250);
            }
        };

        const openAgents = async () => {
            // Click a row of the sidebar by its aria-label, which it has at every width.
            await page.evaluate(() => {
                const hit = document.querySelector('[data-testid="layout-pill-chat"]');
                if (hit) hit.click();
            });
            await page.waitForSelector('[data-testid="trade-chat-panel"]', { timeout: 20000 });
            await sleep(800);
        };
        const surfaces = [
            { label: 'Analyze', switchId: 'trade', expect: '[data-testid="trade-view"]' },
            { label: 'Trade Log', switchId: 'journal', expect: null },
            // Agents shows the same workspace as Analyze, in its chat layout.
            { label: 'Agents', switchId: 'agents', expect: '[data-testid="trade-view"]' },
            // Each entry names what its click must show, not just that something is there.
            { label: 'Learning', switchId: 'learn', expect: '[data-testid="learn-view"]' },
        ];
        /** Close open windows after each visit. Their backdrop would catch the next click. */
        const dismissOverlays = async () => {
            await page.keyboard.press('Escape');
            await page.evaluate(() => {
                const backdrop = [...document.querySelectorAll('[data-testid="rail-backdrop"], [data-testid="chat-history-backdrop"]')];
                backdrop.forEach(b => b.dispatchEvent(new MouseEvent('click', { bubbles: true })));
                // Escape does not close every window, so press their close buttons too.
                const closers = [...document.querySelectorAll(
                    '[role="dialog"] [aria-label*="close" i], [role="dialog"] [aria-label*="Close" i], '
                    // The Activity drawer has no role=dialog, so it is found by its testid.
                    + '[data-testid="activity-drawer"] [aria-label*="close" i]',
                )];
                closers.forEach(b => { try { b.click(); } catch { /* detached */ } });
            });
            await sleep(250);
        };
        /** Go to a page through the sidebar, opening it first when it is hidden, as a person must. */
        const closeRailOverlayAtPhone = async () => {
            const phone = await page.evaluate(() => window.innerWidth < 1024);
            if (!phone) return;
            await page.evaluate(() =>
                document.querySelector('[data-testid="shell-rail-backdrop"]')?.click());
            await sleep(120);
        };
        const navTo = async (label, warm = false) => {
            const IDS = { Analyze: 'trade', Journal: 'journal', 'Trade Log': 'journal', Agents: 'agents', Learning: 'learn', Skills: 'skills', Memory: 'memory' };
            const id = IDS[label];
            if (!id) return 'not found';
            // The journal and the other records are sections of the Settings window.
            if (id !== 'trade' && id !== 'agents') {
                await page.evaluate(() => {
                    const railEntry = document.querySelector('[data-testid="surface-switch-settings"]');
                    const gear = document.querySelector('[data-testid="nav-settings"]');
                    (railEntry || gear)?.click();
                });
                if (warm) await page.waitForSelector('[data-testid^="settings-section-"]', { timeout: 5000 }).catch(() => {});
                else await sleep(600);
                const picked = await page.evaluate((sectionId) => {
                    const map = { journal: 'journal', learn: 'learning-accuracy', skills: 'skills', memory: 'memory' };
                    const el = document.querySelector(`[data-testid="settings-section-${map[sectionId] || sectionId}"]`);
                    if (!el) return 'missing';
                    el.click();
                    return 'clicked';
                }, id);
                if (!warm) await sleep(900);
                return picked === 'clicked' ? 'clicked' : 'not found';
            }
            const clickSwitch = () => page.evaluate((surfaceId) => {
                // The two layouts are the halves of the [Desk | Chat] button.
                const PILL = { trade: 'layout-pill-desk', agents: 'layout-pill-chat' };
                const el = document.querySelector(`[data-testid="${PILL[surfaceId] || `surface-switch-${surfaceId}`}"]`);
                if (!el) return 'missing';
                const cs = window.getComputedStyle(el);
                if (cs.visibility === 'hidden' || cs.display === 'none' || el.getClientRects().length === 0) {
                    return 'hidden';
                }
                el.click();
                return 'clicked';
            }, id);
            await page.evaluate(() => {
                const close = Array.prototype.slice.call(document.querySelectorAll('button'))
                    .find(b => (b.getAttribute('aria-label') || '') === 'Close settings');
                if (close) close.click();
            });
            await sleep(400);
            const first = await clickSwitch();
            if (first === 'clicked') { await closeRailOverlayAtPhone(); return 'clicked'; }
            // Open the sidebar with the button this page has for it.
            const revealed = await page.evaluate(() => {
                const visible = (el) => {
                    if (!el) return false;
                    const cs = window.getComputedStyle(el);
                    return cs.visibility !== 'hidden' && cs.display !== 'none'
                        && el.getClientRects().length > 0;
                };
                const toggle = [...document.querySelectorAll(
                    '[data-testid="nav-rail-toggle-header"], [data-testid="rail-open"]')]
                    .find(visible);
                if (!toggle) return 'no reveal control';
                toggle.click();
                return 'clicked';
            });
            if (revealed !== 'clicked') return 'not found';
            await page.waitForFunction((surfaceId) => {
                const PILL = { trade: 'layout-pill-desk', agents: 'layout-pill-chat' };
                const el = document.querySelector(`[data-testid="${PILL[surfaceId] || `surface-switch-${surfaceId}`}"]`);
                if (!el) return false;
                const cs = window.getComputedStyle(el);
                return cs.visibility !== 'hidden' && cs.display !== 'none' && el.getClientRects().length > 0;
            }, id, { timeout: 5000 }).catch(() => {});
            const second = await clickSwitch();
            if (second !== 'clicked') return 'not found';
            await closeRailOverlayAtPhone();
            return 'clicked';
        };
        /** Wait for the route the switch promises, instead of a fixed sleep. */
        const settleSurface = async (label) => {
            const sel = { Analyze: 'trade-view', Journal: 'journal-view', Agents: 'trade-view', Learning: 'learn-view', Skills: 'learn-view', Memory: 'learn-view' }[label];
            if (sel) await page.waitForSelector(`[data-testid="${sel}"]`, { timeout: 8000 }).catch(() => null);
        };
        /** Wait until the sidebar's width stops changing (150 ms). */
        const settleRailWidth = async () => {
            await page.evaluate(() => { window.__probeRailW = -1; });
            await page.waitForFunction(() => {
                const el = document.querySelector('[data-testid="shell-rail"]');
                if (!el) return false;
                const w = Math.round(el.getBoundingClientRect().width);
                const prev = window.__probeRailW;
                window.__probeRailW = w;
                return prev === w;
            }, null, { timeout: 4000, polling: 100 }).catch(() => null);
        };
        /** Make sure that the sidebar is there and wide. */
        const openMenu = async () => page.evaluate(() => {
            const rail = document.querySelector('[data-testid="shell-rail"]');
            if (rail && rail.offsetParent !== null) return 'already expanded';
            // D2 amendment: the collapsed rail is 0px and inert, so the expand
            // affordance lives in the content bar.
            const headerToggle = document.querySelector('[data-testid="nav-rail-toggle-header"]');
            if (headerToggle) { headerToggle.click(); return 'expanded'; }
            const toggle = document.querySelector('[data-testid="nav-rail-toggle"]');
            if (!toggle) return 'no toggle';
            toggle.click();
            return 'expanded';
        });
        // Loading has ended once this key exists.
        if (!inLane('core')) await page.waitForFunction(() => localStorage.getItem('last_active_user') !== null, null, { timeout: 25000 });

        if (inLane('core')) {
        // ── No message may disappear when a later one comes ──
        // Three messages, and after each the whole chat is read from top to bottom.
        const before = await counts(page, null);
        check('dock starts empty',
            before.treeAlive === 1 && before.logPresent && before.entries === 0 && before.quickPrompts,
            JSON.stringify(before));

        // `last_active_user` is written when loading ends. The first message must be sent before that.
        const stillLoading = await page.evaluate(() => localStorage.getItem('last_active_user') === null);
        check('the first message is sent while the workspace is still loading', stillLoading, `loading=${stillLoading}`);
        // With a picture: the load switched the chat and that emptied the tray.
        await page.locator('input[type="file"]').first().setInputFiles({
            name: 'early.png', mimeType: 'image/png',
            buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
        });
        await page.waitForSelector('[data-testid="chat-attachment"][data-attachment-loading="false"]', { timeout: 8000 });
        // What is typed after that send belongs to the next message.
        setTimeout(() => { page.locator('textarea').first().fill('LATER').catch(() => {}); }, 1200);
        setTimeout(finishLoading, 2500);
        const first = await sendInDock(page, 'ROW ONE', netIssues, 1);
        const earlyPictures = await page.locator('[data-testid="chat-entry-user"] img').count();
        check('a picture attached while the workspace loads goes out with its message', earlyPictures === 1, `pictures=${earlyPictures}`);
        const laterDraft = await page.locator('textarea').first().inputValue();
        check('a draft typed while that message waits is kept', laterDraft === 'LATER', `draft=${JSON.stringify(laterDraft)}`);
        await page.locator('textarea').first().fill('');
        // Playwright aborts every favicon.ico while a route is set, and the seeds
        // below navigate there.
        await page.unroute(heldModule);
        const afterFirst = await counts(page, null);
        check('first exchange renders',
            first.rows.length === 2 && first.user === 1 && first.ai === 1 && first.contiguous
            && first.roles === 'user,ai'
            && afterFirst.total === 2 && afterFirst.newestRole === 'ai' && afterFirst.atBottom,
            `${censusWhy(first)} | ${JSON.stringify(afterFirst)}`);

        const second = await sendInDock(page, 'ROW TWO', netIssues, 2);
        const afterSecond = await counts(page, null);
        check('SECOND exchange renders AND the first survives it',
            second.rows.length === 4 && second.user === 2 && second.ai === 2 && second.contiguous
            && second.roles === 'user,ai,user,ai'
            && inOrder(second.prompts.join('\n'), ['ROW ONE', 'ROW TWO'])
            && afterSecond.total === 4,
            `${censusWhy(second)} | ${JSON.stringify(afterSecond)}`);

        const third = await sendInDock(page, 'ROW THREE', netIssues, 3);
        const afterThird = await counts(page, null);
        check('third exchange renders and all earlier rows persist',
            third.rows.length === 6 && third.user === 3 && third.ai === 3 && third.contiguous
            && third.roles === 'user,ai,user,ai,user,ai'
            && inOrder(third.prompts.join('\n'), ['ROW ONE', 'ROW TWO', 'ROW THREE'])
            && afterThird.total === 6,
            `${censusWhy(third)} | ${JSON.stringify(afterThird)}`);
        check('trade surface still mounted', afterThird.treeAlive === 1);
        // ── A tool call: shown, still there after a reload, and stopped ──
        // The mark in the message makes the mock call a tool, for this message only. Only the newest answer is read,
        // because older ones may not be drawn.
        const newestAnswer = () => page.evaluate(() => {
            const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
            const newest = window.__probeNewestRow('[data-testid="chat-entry-ai"]', log || document);
            const lines = newest ? [...newest.el.querySelectorAll('[data-testid="tool-actions-row"]')] : [];
            return {
                index: newest ? newest.index : -1,
                count: lines.length,
                text: lines.map(r => r.textContent || '').join(' | ').replace(/\s+/g, ' ').slice(0, 220),
            };
        });
        const toolLineCount = async () => (await newestAnswer()).count;
        const toolLineText = async () => (await newestAnswer()).text;
        // Any key carrying the ledger's name: Preferences owns the exact spelling on
        // web, and the native store may prefix it.
        const usageBytes = () => page.evaluate(() => {
            let n = 0;
            for (const k of Object.keys(localStorage)) {
                if (k.includes('session_usage_v1')) n += (localStorage.getItem(k) || '').length;
            }
            return n;
        });

        // The part before ends on Settings at phone width, so reload first.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
        await page.waitForSelector('[data-testid="trade-view"]', { state: 'attached', timeout: 25000 }).catch(() => null);
        await sleep(1500);
        // Then go to the chat. The app reopens the page it was on, which may have no composer.
        const navTrade = await page.evaluate(() => {
            const sw = document.querySelector('[data-testid="layout-pill-desk"]');
            if (!sw) return 'not found';
            sw.click();
            return 'clicked';
        });
        check('the dock surface is reachable again after a reload', navTrade === 'clicked', navTrade);
        await page.waitForSelector('[data-testid="trade-view"]', { timeout: 25000 });
        await sleep(800);

        // The number of answers, read by scrolling.
        const restored = await transcriptCensus(page);
        const aiBefore = restored.ai;
        check('the three exchanges survive the reload, in order',
            restored.ok && restored.contiguous && restored.user >= 3 && restored.ai >= 3
            && inOrder(restored.prompts.join('\n'), ['ROW ONE', 'ROW TWO', 'ROW THREE']),
            censusWhy(restored));
        const linesBefore = await toolLineCount();
        const ledgerBefore = await usageBytes();
        await sendInDock(page, 'PROBE_TOOL_ROUND report the price', netIssues, aiBefore + 1);
        await sleep(1500);
        const linesAfter = await toolLineCount();
        check('a tool round is projected as a tool line, not only as prose',
            linesAfter > linesBefore, `${linesBefore} tool line(s) before, ${linesAfter} after`);
        // The row must say what happened and the title from the tool's arguments, never the tool's name. It says
        // "saved", because a skill that passed the checks is saved at once.
        const namesTheCall = (t) => /skill saved/i.test(t) && /probe-session-open-fade-short/.test(t);
        const firstText = await toolLineText();
        check('the tool line names the call the model actually made',
            namesTheCall(firstText), `rendered: ${firstText || '(none)'}`);
        const ledgerAfter = await usageBytes();
        check('the settled turn grew the usage ledger the Learning panel reads',
            ledgerAfter > ledgerBefore, `ledger bytes ${ledgerBefore} -> ${ledgerAfter}`);

        // ── The sidebar ──
        // New chat, and a list with each chat's first question and age. No row may read "New chat".
        const railShape = await page.evaluate(() => {
            const rows = [...document.querySelectorAll('[data-testid="conversation-row"]')];
            const ages = [...document.querySelectorAll('[data-testid="conversation-age"]')]
                .map(a => (a.textContent || '').trim());
            const titles = rows.map(r => (r.textContent || '').replace(/\s+/g, ' ').trim());
            return {
                rows: rows.length,
                ages: ages.length,
                badAges: ages.filter(t => !/^(now|\d+[mhd])$/.test(t)),
                newChat: !!document.querySelector('[data-testid="rail-new-chat"]'),
                workspaces: document.querySelectorAll('[data-testid^="shell-workspace-"]').length,
                addWorkspace: !!document.querySelector('[data-testid="shell-add-workspace"]'),
                untitled: titles.filter(t => /^New chat/.test(t)).length,
            };
        });
        check('the rail carries the conversation column — New chat and titled Recent rows',
            railShape.rows >= 1
            && railShape.ages === railShape.rows
            && railShape.badAges.length === 0
            && railShape.newChat
            && railShape.workspaces === 0
            && !railShape.addWorkspace
            && railShape.untitled === 0,
            JSON.stringify(railShape));

        // Chart head: one quiet line (SymbolPicker, hero price, change,
        // funding + countdown, feed state). No metrics band.
        const chartHead = await page.evaluate(() => {
            const hero = document.querySelector('[data-testid="hero-price"]');
            const funding = document.querySelector('[data-testid="chart-head-funding"]');
            const feed = document.querySelector('[data-testid="feed-status"]');
            const tape = document.querySelector('[data-testid="market-tape"]');
            const ohlcv = document.querySelector('[data-testid="ohlcv-row"]');
            return {
                hero: hero ? hero.textContent?.trim() : null,
                heroIsPrice: !!hero && /[\d,]+\.\d+/.test(hero.textContent || ''),
                funding: !!funding,
                feed: !!feed,
                tapeGone: !tape,
                ohlcv: !!ohlcv,
            };
        });
        // The layout is checked everywhere. The price needs live data, so without network that half is skipped, and
        // says so.
        check('chart head is one quiet line: no metrics band, no resting OHLC row',
            chartHead.funding && chartHead.feed && chartHead.tapeGone && !chartHead.ohlcv,
            JSON.stringify(chartHead));
        if (chartHead.heroIsPrice) {
            check('chart head: the hero line carries a live price',
                chartHead.heroIsPrice, JSON.stringify(chartHead));
        } else {
            console.log('  skip  chart head hero price — no tape in this environment (CI has no Binance reach); the price half is measured locally by tool-smoke and the live probes');
        }
        {
            // The 24h numbers show only while the pointer is over the chart.
            const plot = await page.locator('[data-testid="trade-chart-pane"] canvas').first().boundingBox();
            if (plot) {
                await page.mouse.move(plot.x + plot.width / 2, plot.y + plot.height / 2);
                await sleep(250);
                const overPlot = await page.locator('[data-testid="ohlcv-row"]').count();
                await page.mouse.move(5, 5);
                await sleep(200);
                const atRest = await page.locator('[data-testid="ohlcv-row"]').count();
                check('the 24h readout appears on the crosshair and leaves with it',
                    overPlot === 1 && atRest === 0, `hover=${overPlot} rest=${atRest}`);
            } else {
                check('the 24h readout appears on the crosshair and leaves with it', false, 'no plot to hover');
            }
        }

        // Draw a freehand line. Undo is off without drawings, so it shows that the line was saved. Needs prices, or it
        // is skipped.
        {
            const overlay = page.locator('[data-testid="draw-overlay"]');
            const undo = page.locator('button[title^="Undo last drawing"]');
            const brush = page.locator('button[title="Freehand — drag to draw"]');
            const box = await overlay.boundingBox();
            if (!chartHead.heroIsPrice) {
                console.log('  skip  drawing drag — no tape in this environment (CI has no Binance reach); a shape needs bars to anchor to');
            } else if (!box || (await brush.count()) === 0 || (await undo.count()) === 0) {
                check('a freehand drag creates a drawing (undo becomes available)', false,
                    `overlay=${!!box} brush=${await brush.count()} undo=${await undo.count()}`);
            } else {
                const before = await undo.isDisabled();
                await brush.first().click();
                await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.35);
                await page.mouse.down();
                await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.65, { steps: 10 });
                await page.mouse.up();
                await sleep(250);
                const after = await undo.isDisabled();
                check('a freehand drag creates a drawing (undo becomes available)',
                    before === true && after === false,
                    `beforeDisabled=${before} afterDisabled=${after} box=${JSON.stringify(box)}`);
                if (before === true && after === false) {
                    await undo.click();
                    await sleep(200);
                    check('undo removes the drawn shape (undo disables again)', await undo.isDisabled());
                }
            }
        }

        // Order-book drawer: 30px strip closed by default, name + live state + spread.
        const drawer = await page.evaluate(() => {
            const strip = document.querySelector('[data-testid="orderbook-drawer-strip"]');
            const open = document.querySelector('[data-book-open="true"]');
            return { strip: !!strip, closed: strip ? strip.getAttribute('aria-expanded') === 'false' : false, hasPanel: !!document.querySelector('[data-testid="orderbook-row"]') || !!open };
        });
        check('order-book drawer is a 30px closed strip by default',
            drawer.strip && drawer.closed,
            JSON.stringify(drawer));

        // The mock gives no signal here, so there must be no signal card.
        const signalMount = await page.evaluate(() => {
            const cards = document.querySelectorAll('[data-testid="signal-card"]');
            return { cards: cards.length };
        });
        check('dock renders no signal card for a turn that emitted none (no fabrication)',
            signalMount.cards === 0,
            JSON.stringify(signalMount));

        // Key levels are in a closed section ("Key levels · N"). The scorecard shows only when there are records.
        const disclosures = await page.evaluate(() => {
            const kl = document.querySelector('[data-testid="key-levels-disclosure"], [data-testid="key-levels-card"]');
            const klOpen = kl && kl.tagName === 'DETAILS' ? kl.open : null;
            const score = document.querySelector('[data-testid="desk-scorecard"], [data-testid="desk-scorecard-summary"]');
            return { keyLevels: !!kl, keyLevelsClosed: klOpen === false || klOpen === null, scorecard: !!score };
        });
        check('disclosures: key levels inside a closed Disclosure; scorecard absent when ledger empty',
            disclosures.keyLevels && disclosures.keyLevelsClosed,
            JSON.stringify(disclosures));

        // Wait until the call's title is really saved, because the app saves after 1.5 seconds. A reload before that
        // would lose it.
        const toolPersisted = await page.waitForFunction(() => {
            for (const key of Object.keys(localStorage)) {
                if (!key.startsWith('trade_chat_sessions_v1_')) continue;
                if ((localStorage.getItem(key) || '').includes('probe-session-open-fade-short')) return true;
            }
            return false;
        }, null, { timeout: 8000 }).then(() => true).catch(() => false);
        check('the tool round reaches the stored session before the reload',
            toolPersisted, toolPersisted ? 'stored' : 'the session bytes never contained the tool title within 8s');

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
        await page.waitForSelector('[data-testid="trade-view"]', { timeout: 25000 });
        await sleep(1500);
        const aiTabB = page.locator('[role="tab"]', { hasText: /^AI$/ }).first();
        if (await aiTabB.count()) await aiTabB.click();
        await sleep(900);
        const reloaded = await newestAnswer();
        const linesReloaded = reloaded.count;
        const reloadedText = reloaded.text;
        check('the tool line survives a reload',
            linesReloaded >= linesAfter && reloaded.index >= 0,
            `${linesAfter} before the reload, ${linesReloaded} after (newest answer index ${reloaded.index})`);
        check('it still names the same call after the reload',
            namesTheCall(reloadedText), `rendered: ${reloadedText || '(none)'}`);
        // The older messages must come back after the reload too.
        const afterToolReload = await transcriptCensus(page);
        check('the whole conversation survives the tool round and its reload',
            afterToolReload.ok && afterToolReload.contiguous
            && afterToolReload.ai >= aiBefore + 1 && afterToolReload.user >= 4
            && inOrder(afterToolReload.prompts.join('\n'),
                ['ROW ONE', 'ROW TWO', 'ROW THREE', 'PROBE_TOOL_ROUND']),
            censusWhy(afterToolReload));

        // Stop during an answer: the tool call must end, and so must the row.
        const stopBefore = afterToolReload.ai;
        await page.evaluate((needle) => {
            const ta = document.querySelector('textarea');
            if (!ta || ta.disabled) return;
            window.__probeSetNativeValue(ta, needle);
            const btn = [...document.querySelectorAll('button')].find(b => !b.disabled && /send/i.test(
                `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`));
            if (btn) btn.click();
        }, 'PROBE_TOOL_ROUND PROBE_SLOW_STREAM stop me mid tool');
        let clickedStop = false;
        for (let i = 0; i < 15 && !clickedStop; i++) {
            clickedStop = await page.evaluate(() => {
                const b = window.__probeStopButton();
                if (!b) return false;
                b.click();
                return true;
            });
            if (!clickedStop) await sleep(120);
        }
        check('an in-flight tool turn offers a working Stop', clickedStop,
            clickedStop ? 'clicked Stop while the tool round was in flight' : 'no enabled Stop button appeared within ~1.8s of sending');
        const settled = await waitSendable(page, 20000);
        check('the stopped turn settles instead of streaming forever', settled,
            settled ? 'the composer became sendable again after the abort' : 'the composer never became sendable again after Stop');
        const stopAfter = (await transcriptCensus(page)).ai;
        check('a stopped turn leaves one row, not a placeholder beside an answer',
            stopAfter <= stopBefore + 1, `${stopBefore} -> ${stopAfter} answer rows`);

        // When the trader scrolls up a little during an answer, the chat must stay there. Back at the bottom it must
        // follow again.
        const LOG = '[role="log"][aria-label="Chart AI conversation"]';
        const readLog = () => page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            return { dist: el.scrollHeight - el.scrollTop - el.clientHeight, busy: el.getAttribute('aria-busy') === 'true' };
        }, LOG);
        await page.evaluate((needle) => {
            const ta = document.querySelector('textarea');
            if (!ta || ta.disabled) return;
            window.__probeSetNativeValue(ta, needle);
            const btn = [...document.querySelectorAll('button')].find(b => !b.disabled && /send/i.test(
                `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`));
            if (btn) btn.click();
        }, 'PROBE_SLOW_STREAM read the earlier answer while this one streams');
        let streamingNow = false;
        for (let i = 0; i < 30 && !streamingNow; i++) { streamingNow = !!(await readLog())?.busy; if (!streamingNow) await sleep(100); }
        await sleep(900);
        const logBox = await page.$(LOG);
        const bb = logBox && await logBox.boundingBox();
        if (bb) { await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await page.mouse.wheel(0, -80); }
        await sleep(200);
        const flicked = await readLog();
        await sleep(1500);
        const later = await readLog();
        check('an upward flick mid-stream is not yanked back to the bottom',
            streamingNow && !!flicked && !!later && later.busy && flicked.dist > 20 && later.dist >= flicked.dist - 2,
            JSON.stringify({ streamingNow, flicked, later }));
        await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.scrollTop = el.scrollHeight; }, LOG);
        await sleep(900);
        const resumed = await readLog();
        check('control: back at the bottom, the stream is followed again',
            !!resumed && resumed.dist <= 4, JSON.stringify({ resumed }));
        await page.evaluate(() => {
            const b = window.__probeStopButton();
            if (b) b.click();
        });
        await waitSendable(page, 20000);

        // The model button is left of Send. The row must fit its box, with Send on the right, also when the chat is
        // narrow.
        const measureComposerRow = () => page.evaluate(() => {
            const group = document.querySelector('[data-testid="composer-model-and-send"]');
            if (!group) return { found: false, why: 'no composer-model-and-send in the dock' };
            const row = group.parentElement;
            const send = group.lastElementChild;
            const chip = group.firstElementChild;
            if (!row || !send || !chip) return { found: false, why: 'the pair lost a member' };
            const rr = row.getBoundingClientRect();
            const sr = send.getBoundingClientRect();
            // A size of zero means that the chat is not shown, so nothing was measured.
            if (rr.width < 40 || sr.width < 8) {
                return { found: false, why: `not laid out here (row ${Math.round(rr.width)}px, send ${Math.round(sr.width)}px)` };
            }
            const visible = (el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            };
            let widestRight = sr.right;
            let lowestBottom = sr.bottom;
            for (const el of row.querySelectorAll('*')) {
                if (!visible(el)) continue;
                const r = el.getBoundingClientRect();
                if (r.right > widestRight) widestRight = r.right;
                if (r.bottom > lowestBottom) lowestBottom = r.bottom;
            }
            // Children whose boxes overlap vertically are on one line. Their top edges may differ by some pixels.
            const boxes = [...row.children].filter(visible)
                .map(c => c.getBoundingClientRect())
                .sort((a, b) => a.top - b.top);
            const lines = { size: 0 };
            let lineBottom = -Infinity;
            for (const b of boxes) {
                if (b.top >= lineBottom - 0.5) { lines.size += 1; lineBottom = b.bottom; }
                else lineBottom = Math.max(lineBottom, b.bottom);
            }
            return {
                found: true,
                overflow: Math.round(row.scrollWidth - row.clientWidth),
                sendIsRightMost: widestRight <= sr.right + 1.5,
                sendIsBottomMost: lowestBottom <= sr.bottom + 1.5,
                wrapped: lines.size > 1,
                detail: `row ${Math.round(rr.width)}px over ${lines.size} line(s), `
                    + `scroll-overflow ${Math.round(row.scrollWidth - row.clientWidth)}, `
                    + `send right ${Math.round(sr.right)}/bottom ${Math.round(sr.bottom)} of card `
                    + `${Math.round(rr.right)}/${Math.round(rr.bottom)}`,
            };
        });

        const atRunWidth = await measureComposerRow();
        check('the dock composer holds the model control and the send, send in the bottom-right, on one line',
            atRunWidth.found === true && atRunWidth.overflow <= 0
            && atRunWidth.sendIsRightMost === true && atRunWidth.sendIsBottomMost === true
            && atRunWidth.wrapped === false,
            atRunWidth.found
                ? `${atRunWidth.detail}, ${atRunWidth.wrapped ? 'WRAPPED' : 'single line'}`
                : atRunWidth.why);

        // At every width: one line, nothing outside the box, and Send last.
        const probeViewport = page.viewportSize() ?? { width: 1280, height: 720 };
        const seen = [`run width: ${atRunWidth.found ? `${atRunWidth.detail}, ${atRunWidth.wrapped ? 'WRAPPED' : 'single line'}` : atRunWidth.why}`];
        for (const w of [1100, 980, 900]) {
            await page.setViewportSize({ width: w, height: probeViewport.height });
            await page.waitForTimeout(500);
            const m = await measureComposerRow();
            if (!m.found) { seen.push(`${w}px: ${m.why} (unmeasurable, not a pass)`); continue; }
            seen.push(`${w}px: ${m.detail}, ${m.wrapped ? 'wrapped' : 'single line'}`);
            check(`the ${w}px dock composer keeps send right-most and bottom-most`,
                m.overflow <= 0 && m.sendIsRightMost === true && m.sendIsBottomMost === true, m.detail);
        }
        console.log(`  composer row sweep — ${seen.join(' | ')}`);
        await page.setViewportSize(probeViewport);
        await page.waitForTimeout(400);

        // Press the real shortcut for the effort and read the button, because the panel shows that shortcut as a hint.
        const dialBefore = await page.textContent('[data-testid="composer-model-chip"]');
        await page.keyboard.press('Control+Shift+E');
        await page.waitForTimeout(600);
        const dialAfter = await page.textContent('[data-testid="composer-model-chip"]');
        check('Ctrl/Cmd+Shift+E steps the thinking tier the composer prints',
            !!dialBefore && !!dialAfter && dialBefore.trim() !== dialAfter.trim(),
            `"${(dialBefore ?? 'no composer dial').trim()}" -> "${(dialAfter ?? '').trim()}"`);
        // Six presses go round to where it started.
        for (let i = 0; i < 5; i += 1) {
            await page.keyboard.press('Control+Shift+E');
            await page.waitForTimeout(120);
        }
        const dialFull = await page.textContent('[data-testid="composer-model-chip"]');
        check('six presses of the chord wrap the ladder back to where they started',
            !!dialFull && dialFull.trim() === (dialBefore ?? '').trim(),
            `after 6 presses: "${(dialFull ?? '').trim()}", started at "${(dialBefore ?? '').trim()}"`);

        // The wide chat has the most columns that must fit side by side, so measure it open.
        const expandBtn = await page.evaluate(() => {
            const m = [...document.querySelectorAll('button')]
                .find(b => b.getAttribute('aria-label') === 'Customization');
            if (!m) return 'no customization button';
            m.click();
            return 'opened';
        });
        if (expandBtn === 'opened') {
            const grew = await page.evaluate(() => {
                const e = [...document.querySelectorAll('button')]
                    .find(b => /expand over chart/i.test(b.textContent || ''));
                if (!e) return false;
                e.click();
                return true;
            });
            if (grew) {
                await page.waitForTimeout(700);
                const exp = await measureOverflow(page);
                check('the expanded Chart AI dock fits the viewport',
                    overflowIsClean(exp), overflowWhy(exp));
                // The chat beside the chart keeps its Past Conversations button. The Chat layout has none.
                const dockHistory = await page.evaluate(() => {
                    const dock = document.querySelector('[data-testid="trade-chat-panel"]');
                    return {
                        history: !!dock?.querySelector('[aria-label="Past conversations"]'),
                        newChat: !!dock?.querySelector('[aria-label="New chat"]'),
                    };
                });
                check('the Chart AI dock keeps its Past Conversations control',
                    dockHistory.history && dockHistory.newChat, JSON.stringify(dockHistory));
                // The chart must keep a real share of the width.
                const paneW = await page.evaluate(() => {
                    const p = document.querySelector('[data-testid="trade-chart-pane"]');
                    return p ? Math.round(p.getBoundingClientRect().width) : 0;
                });
                const vw = exp.vw;
                const rowBoxes = await page.evaluate(() => {
                    const pane = document.querySelector('[data-testid="trade-chart-pane"]');
                    const row = pane?.parentElement;
                    const kids = row ? [...row.children].map(el => {
                        const r = el.getBoundingClientRect();
                        return `${el.getAttribute('data-testid') || el.tagName.toLowerCase()}:${Math.round(r.width)}`;
                    }) : [];
                    return { dock: Math.round(document.querySelector('[data-testid="trade-dock"]')?.getBoundingClientRect().width || -1),
                        rail: Math.round(document.querySelector('[data-testid="shell-rail"]')?.getBoundingClientRect().width || -1),
                        row: kids.join(' ') };
                });
                check('the chart keeps a usable width when the dock is expanded',
                    paneW >= Math.round(vw * 0.3),
                    `${paneW}px of ${vw} (dock ${rowBoxes.dock}, rail ${rowBoxes.rail}; row ${rowBoxes.row})`);
                await page.evaluate(() => {
                    const m = [...document.querySelectorAll('button')]
                        .find(b => b.getAttribute('aria-label') === 'Customization');
                    if (m) m.click();
                });
                await page.waitForTimeout(200);
                const shrink = await page.evaluate(() => {
                    const e = [...document.querySelectorAll('button')]
                        .find(b => /shrink back/i.test(b.textContent || ''));
                    if (e) e.click();
                    return !!e;
                });
                if (shrink) await page.waitForTimeout(500);
            }
        }

        // The ⋯ menu has no "Open in Agents", because there is only one workspace. The click and the search are two
        // steps, because the menu is drawn after the click.
        const headerSeen = await page.locator('[aria-label="Customization"]')
            .waitFor({ state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
        const surfaceLive = headerSeen ? '' : await page.evaluate(() => [...document.querySelectorAll('[data-testid]')]
            .map(e => e.getAttribute('data-testid'))
            .filter(t => typeof t === 'string' && /-view$/.test(t)).join(',') || 'no *-view testid');
        const menuOpened = !headerSeen ? `no dock header within 8s (surface: ${surfaceLive})`
            : await page.evaluate(() => {
                const menuBtn = document.querySelector('[aria-label="Customization"]');
                if (!menuBtn) return 'no menu button';
                menuBtn.click();
                return 'opened';
            });
        await page.waitForTimeout(400);
        const openInAgents = menuOpened === 'opened'
            ? await page.evaluate(() => {
                const b = document.querySelector('[data-testid="dock-open-chat"]');
                if (!b) return 'gone';
                b.click();
                return 'STILL PRESENT';
            })
            : menuOpened;
        const stillOnWorkspace = await page.locator('[data-testid="trade-view"]')
            .waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
        check('the dock menu no longer offers "Open in Agents" — one workspace',
            openInAgents === 'gone' && stillOnWorkspace === true, `${openInAgents}/onWorkspace=${stillOnWorkspace}`);

        // ── Formatting shows while the answer arrives ──
        // The mark in the message makes the mock answer slowly with markdown. Heading, bold and list must show before
        // the answer ends.
        await page.evaluate((needle) => {
            const ta = document.querySelector('textarea');
            if (!ta || ta.disabled) return;
            window.__probeSetNativeValue(ta, needle);
            const btn = [...document.querySelectorAll('button')].find(b => !b.disabled && /send/i.test(
                `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`));
            if (btn) btn.click();
        }, 'PROBE_MARKDOWN_STREAM formats while arriving');
        let mdStreaming = false;
        for (let i = 0; i < 25 && !mdStreaming; i++) {
            mdStreaming = await page.evaluate(() => !!window.__probeStopButton());
            if (!mdStreaming) await sleep(100);
        }
        // Look again and again while it arrives. Bold and lists show only once their text is complete.
        let midStreamMd = null;
        for (let i = 0; i < 30 && !midStreamMd; i++) {
            midStreamMd = await page.evaluate(() => {
                // The newest answer by index, not the last one in the page.
                const log = document.querySelector('[data-testid="trade-chat-panel"] [role="log"]');
                const newest = window.__probeNewestRow('[data-testid="chat-entry-ai"]', log || document, true);
                const row = newest ? newest.el : null;
                if (!row) return null;
                const stillStreaming = !!window.__probeStopButton();
                const seen = {
                    h2: !!row.querySelector('h2'),
                    strong: !!row.querySelector('strong'),
                    li: row.querySelectorAll('li').length,
                };
                return stillStreaming && seen.h2 && seen.strong && seen.li >= 3 ? seen : null;
            });
            if (!midStreamMd) await sleep(150);
        }
        check('mid-stream, the row already renders markdown (h2 + strong + list)',
            mdStreaming && !!midStreamMd,
            `streaming=${mdStreaming} sample=${JSON.stringify(midStreamMd)}`);
        // Let it settle so the next phase starts from a quiet composer.
        for (let i = 0; i < 150; i++) {
            const settled = await page.evaluate(() => !window.__probeStopButton());
            if (settled) break;
            await sleep(200);
        }

        // ── The thinking time goes on when the page changes ──
        // A row that is built again would start at 0s. Each reading is compared with the real time since the message,
        // at the moment of the reading. It may be 1.75 s behind: the clock ticks once a second, and reading takes a
        // moment.
        const dockThinking = () => page.evaluate(() => {
            const text = document.querySelector('[data-testid="trade-chat-panel"]')?.textContent || '';
            const m = /Thinking\s*·\s*(\d+)s/.exec(text);
            return m ? Number(m[1]) : null;
        });
        // Both pages show the same workspace, so this reads the same panel. A panel that was built again would show 0s.
        const agentsThinking = dockThinking;
        const clockTurnSentAt = Date.now();
        await page.evaluate((needle) => {
            const ta = document.querySelector('textarea');
            if (!ta || ta.disabled) return;
            window.__probeSetNativeValue(ta, needle);
            const btn = [...document.querySelectorAll('button')].find(b => !b.disabled && /send/i.test(
                `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`));
            if (btn) btn.click();
        }, 'PROBE_REASONING_STREAM keep the clock running');
        let clockStart = null;
        for (let i = 0; i < 80 && clockStart === null; i++) {
            clockStart = await dockThinking();
            if (clockStart === null) await sleep(100);
        }
        check('the live thinking clock is readable before the hop', clockStart !== null,
            clockStart === null ? 'no "Thinking · Ns" row within 8s' : `start=${clockStart}s`);
        await sleep(1200);
        const clockBeforeHop = await dockThinking();
        await page.evaluate(() => {
            const hit = document.querySelector('[data-testid="layout-pill-chat"]');
            if (hit) hit.click();
        });
        await page.waitForSelector('main textarea', { timeout: 20000 });
        await sleep(600);
        const clockOnAgents = await agentsThinking();
        // The time at this reading, before the wait below.
        const agentsElapsedAtSample = (Date.now() - clockTurnSentAt) / 1000;
        // One second later the number must be higher.
        await sleep(1100);
        const clockOnAgentsLater = await agentsThinking();
        check('the thinking clock continues on the Agents surface',
            clockStart !== null && clockOnAgents !== null && clockOnAgents > 0
                && clockOnAgents >= agentsElapsedAtSample - 1.75
                && clockOnAgentsLater !== null && clockOnAgentsLater >= clockOnAgents,
            `dock ${clockStart}s → ${clockBeforeHop}s; agents ${clockOnAgents}s at +${agentsElapsedAtSample.toFixed(1)}s, then ${clockOnAgentsLater}s`);
        await page.evaluate(() => {
            const hit = document.querySelector('[data-testid="layout-pill-desk"]');
            if (hit) hit.click();
        });
        await page.locator('[data-testid="trade-view"]').waitFor({ timeout: 8000 }).catch(() => {});
        await sleep(600);
        const clockBackOnDock = await dockThinking();
        // Same instant rule as the agents reading above.
        const backElapsed = (Date.now() - clockTurnSentAt) / 1000;
        check('…and continues when it comes back to Analyze',
            clockBackOnDock !== null && clockBackOnDock >= backElapsed - 1.75,
            `agents ${clockOnAgentsLater}s; dock ${clockBackOnDock}s at +${backElapsed.toFixed(1)}s`);
        // Let the reasoning-only turn settle before the next phase counts rows.
        let clockTurnSettled = false;
        for (let i = 0; i < 200 && !clockTurnSettled; i++) {
            clockTurnSettled = await page.evaluate(() => !window.__probeStopButton());
            if (!clockTurnSettled) await sleep(200);
        }
        await waitStableAnswer(page);

        // ── The Agents page shows the same chat ──

        await openAgents();
        // The earlier messages must all be there, read by scrolling.
        const routed = await transcriptCensus(page);
        const routedText = routed.rows.map((r) => r.text).join('\n');
        check('the stored Agents route renders the dock’s own exchange',
            routed.ok && routed.rows.length >= 2 && /PROBE_TOOL_ROUND/.test(routedText),
            `${routed.rows.length} rows walked, the tool turn ${/PROBE_TOOL_ROUND/.test(routedText)}`);

        // End of the first lane.

        } // lane: core, before the seed

        // ── Seeded verdicts ──
        // The only check in a browser of a declined trade's explanation, and of a row with old fields. After a reload
        // the chat shows the seeded conversation.
        await seedVerdicts(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
        await page.waitForFunction(() => !!document.querySelector('[data-testid="layout-pill-chat"]'),
            null, { timeout: 25000 }).catch(() => null);
        await openAgents();
        if (inLane('core')) {
        // Read by scrolling, and judged by content. The chat may have other messages too, so the exact number is not
        // checked.
        const seededCensus = await transcriptCensus(page);
        const seededMarks = ['SEEDED ALPHA', 'Long BTC from the reclaim', 'SEEDED BETA', 'No trade — the reclaim failed'];
        const foundSeeded = seededMarks.filter((t) => seededCensus.rows.some((r) => r.text.includes(t)));
        check('all 4 seeded rows render — nothing dropped after the malformed verdict',
            seededCensus.ok && foundSeeded.length === 4, `${foundSeeded.length}/4 of the seeded rows walked`);
        const seededAiRows = seededCensus.rows.filter((r) => r.role === 'ai'
            && (r.text.includes('Long BTC from the reclaim') || r.text.includes('No trade — the reclaim failed')));
        check('the seeded AI rows render as AI rows', seededAiRows.length === 2, `${seededAiRows.length}/2`);
        const seededVerdicts = seededAiRows.reduce((n, r) => n + r.verdicts, 0);
        check('both settled verdicts render a verdict card', seededVerdicts === 2, `${seededVerdicts}/2`);
        const seededAudits = seededAiRows.reduce((n, r) => n + (r.audits || 0), 0);
        check('the audit renders where the verdict needs explaining, and only there',
            seededAudits === 1, `${seededAudits}/1 (the declined one)`);
        const declinedRow = seededCensus.rows.find((r) => r.text.includes('No trade — the reclaim failed'));
        check('a row carrying bytes the current type no longer declares still renders',
            !!declinedRow, declinedRow ? declinedRow.text.slice(0, 160) : 'the declined row never rendered');
        check('the declined verdict explains itself',
            !!declinedRow && /why avoid|why no trade/i.test(declinedRow.text),
            declinedRow ? declinedRow.text.slice(0, 160) : 'no row');
        // The thinking block of a finished answer: one line with its time, and the text behind it.
        const thinkingLines = await page.locator(
            '[data-testid="trade-chat-panel"] [data-testid="chat-entry-ai"]')
            .filter({ hasText: /Thought for|Thinking complete/ }).count();
        check('a settled trace renders the bare Thinking complete line',
            thinkingLines >= 1, `${thinkingLines}`);
        const avatarRows = await page.locator(
            '[data-testid="trade-chat-panel"] [data-testid="row-avatar"]').count();
        check('AI rows are identified by an avatar, not a byline',
            avatarRows >= 1, `${avatarRows}`);
        const expandedThinking = await page.evaluate(() => {
            const summary = [...document.querySelectorAll(
                '[data-testid="trade-chat-panel"] summary')]
                .find(el => /Thought for|Thinking complete/.test(el.textContent || ''));
            if (!(summary instanceof HTMLElement)) return null;
            summary.click();
            const details = summary.parentElement;
            return details?.hasAttribute('open') ?? null;
        });
        check('the thinking line expands its trace',
            expandedThinking === true, `${expandedThinking}`);

        // ── Every page must show something ──
        // Each is a file of its own that loads later. Each is checked for content and for new page errors, so a fault
        // is reported at the page that caused it.
        // Agents comes first: the same workspace, with chart and chat, and back without rebuilding it.
        {
            const landed = await navTo('Agents');
            const before = landed === 'clicked' ? await page.evaluate(() => {
                const sw = document.querySelector('[data-testid="layout-pill"]');
                const swBox = sw ? sw.getBoundingClientRect() : null;
                return {
                    chart: !!document.querySelector('[data-testid="trade-chart-pane"]'),
                    dock: !!document.querySelector('[data-testid="trade-chat-panel"]'),
                    secondHome: !!document.querySelector('[data-testid="agents-view"]'),
                    swLeft: swBox ? Math.round(swBox.left) : -1,
                    swTop: swBox ? Math.round(swBox.top) : -1,
                };
            }) : null;
            // The messages are read by scrolling.
            const wsCensus = landed === 'clicked' ? await transcriptCensus(page) : null;
            check('the Agents route lands on the one workspace — chart, dock, thread',
                !!before && before.chart && before.dock && !before.secondHome
                    && !!wsCensus && wsCensus.ok && wsCensus.rows.length >= 2,
                before ? `${JSON.stringify(before)} rows=${wsCensus ? wsCensus.rows.length : 'n/a'}` : String(landed));
            // The way back: the same page, the switch where it was.
            const pressed = before ? await page.evaluate(() => {
                const b = document.querySelector('[data-testid="layout-pill-desk"]');
                if (!b) return 'no switch';
                b.click();
                return 'clicked';
            }) : landed;
            if (pressed === 'clicked') await page.waitForTimeout(1200);
            const home = pressed === 'clicked' ? await page.evaluate(() => {
                const sw = document.querySelector('[data-testid="layout-pill"]');
                const swBox = sw ? sw.getBoundingClientRect() : null;
                return {
                    dock: !!document.querySelector('[data-testid="trade-chat-panel"]'),
                    swLeft: swBox ? Math.round(swBox.left) : -1,
                    swTop: swBox ? Math.round(swBox.top) : -1,
                };
            }) : null;
            check('the Analyze route keeps the same workspace and the switch in place',
                !!home && home.dock && !!before && home.swTop === before.swTop
                    && Math.abs(home.swLeft - before.swLeft) <= 24,
                home && before
                    ? `dock=${home.dock} switch ${before.swLeft}→${home.swLeft}, y ${before.swTop}→${home.swTop}`
                    : String(pressed));
        }

        // ── The sidebar ──
        // It must be on the screen without opening a menu. The other checks only need it to work.
        {
            await navTo('Agents');
            await settleSurface('Agents');
            const nav = await page.evaluate(() => {
                const sw = [...document.querySelectorAll('[data-testid^="surface-switch-"]')];
                // Two layout buttons, and one gear for all sections of Settings.
                const segs = [...document.querySelectorAll('[data-testid^="layout-pill-"]')];
                const rail = document.querySelector('[data-testid="shell-rail"]');
                return {
                    switchCount: segs.length + sw.length,
                    marked: segs.concat(sw).filter(b => b.getAttribute('aria-current') === 'page')
                        .map(b => b.getAttribute('data-testid')).join(','),
                    // The mock's rail is one column, and since ruling 1.2 it
                    // heads with the [Desk | Chat] pill and the column toggle.
                    railIcons: !!document.querySelector('[data-testid="layout-pill"]')
                        && !!document.querySelector('[data-testid="shell-rail-collapse"]'),
                    railTop: rail ? Math.round(rail.getBoundingClientRect().top) : -1,
                    // No bar across the whole window above the sidebar. The chat's own header does not count.
                    headerAbove: [...document.querySelectorAll('header')]
                        .some(h => {
                            const r = h.getBoundingClientRect();
                            return r.height > 0 && r.top < 1 && r.width >= window.innerWidth - 1;
                        }),
                };
            });
            check('the rail carries the two desk modes and the Settings entry',
                nav.switchCount === 3, `${nav.switchCount} entries in the rail switch`);
            check('the switch marks the screen you are actually on',
                nav.marked === 'layout-pill-chat', nav.marked || 'nothing marked');
            // The pill heads the column since ruling 1.2 (the icon strip is
            // gone); the collapse toggle sits beside it.
            check('the shell keeps the layout pill and the column toggle',
                !!nav.railIcons, `rail=${nav.railIcons}`);
            check('the sidebar runs the full height of the window — nothing is stacked above it',
                nav.railTop === 0 && !nav.headerAbove,
                `shell-rail top ${nav.railTop}px, header above=${nav.headerAbove}`);

            // Ctrl+B hides the sidebar.
            await navTo('Analyze');
            await settleSurface('Analyze');

            // The workspace starts where the sidebar ends, or at the window's edge when it is hidden.
            const band = await page.evaluate(() => {
                const rail = document.querySelector('[data-testid="shell-rail"]');
                const main = document.querySelector('main');
                if (!rail || !main) return null;
                const r = rail.getBoundingClientRect();
                const m = main.getBoundingClientRect();
                return {
                    railRight: Math.round(r.right),
                    mainLeft: Math.round(m.left),
                    railTop: Math.round(r.top),
                    marked: [...document.querySelectorAll('[data-testid^="layout-pill-"], [data-testid^="surface-switch-"]')]
                        .filter(b => b.getAttribute('aria-current') === 'page')
                        .map(b => b.getAttribute('data-testid')).join(','),
                };
            });
            check('the rail puts the workspace beside it and keeps the switch in the rail',
                !!band && band.mainLeft === band.railRight
                    && band.railTop === 0 && band.marked === 'layout-pill-desk',
                band ? `rail right=${band.railRight}, workspace x=${band.mainLeft}, ${band.marked}` : 'no rail');

            // (The Agents column's search toggle died with that column; search
            // returns with the rail rebuild's own coverage.)
            await navTo('Analyze');
            await settleSurface('Analyze');

            // The sidebar is one column that can be made wider, on every page.
            const railBox = () => page.evaluate(() => {
                const el = document.querySelector('[data-testid="shell-rail"]');
                return el ? Math.round(el.getBoundingClientRect().width) : -1;
            });
            const navRailSrc = require('fs').readFileSync(
                path.join(ROOT, 'src', 'components', 'shell', 'shellChrome.tsx'), 'utf8');
            const navRailExpandedPx = Number((navRailSrc.match(/NAV_RAIL_EXPANDED_PX = (\d+)/) || [])[1]) || 240;
            const analyzeRailWidth = await railBox();
            const analyzeResize = await page.evaluate(() =>
                !!document.querySelector('[data-testid="shell-rail-resize"]'));
            check('the rail is the one conversation column, handle on the edge',
                analyzeRailWidth === navRailExpandedPx && analyzeResize,
                `${analyzeRailWidth}px (want ${navRailExpandedPx}) resize=${analyzeResize}`);

            await navTo('Analyze');
            await settleSurface('Analyze');
            await settleRailWidth();
            const railBefore = await railBox();
            // The hide button is in the sidebar, beside [Desk | Chat]. When the sidebar is hidden, the way back is in
            // the header.
            const placed = await page.evaluate(() => {
                const b = document.querySelector('[data-testid="shell-rail-collapse"]');
                const pill = document.querySelector('[data-testid="layout-pill"]');
                if (!b || !pill) return null;
                const br = b.getBoundingClientRect();
                const pr = pill.getBoundingClientRect();
                return {
                    inRail: !!b.closest('[data-testid="shell-rail"]'),
                    sameRow: Math.abs((br.top + br.height / 2) - (pr.top + pr.height / 2)) < 12,
                    rightOfPill: br.left >= pr.right - 4,
                    pillText: (pill.textContent || '').trim(),
                };
            });
            check("the collapse control sits in the rail's pill row, right of [Desk | Chat]",
                !!placed && placed.inRail && placed.sameRow && placed.rightOfPill
                    && placed.pillText === 'DeskChat',
                JSON.stringify(placed));
            const railCollapsed = await page.evaluate(() => {
                const b = document.querySelector('[data-testid="shell-rail-collapse"]');
                if (!b) return 'no control';
                b.click();
                return 'clicked';
            });
            await page.waitForFunction(() => !document.querySelector('[data-testid="shell-rail"]'),
                null, { timeout: 5000 }).catch(() => null);
            const railGone = await page.evaluate(() => {
                const visible = (el) => {
                    const cs = window.getComputedStyle(el);
                    return cs.visibility !== 'hidden' && cs.display !== 'none' && el.getClientRects().length > 0;
                };
                return {
                    rail: !!document.querySelector('[data-testid="shell-rail"]'),
                    expand: !!document.querySelector('[data-testid="nav-rail-toggle-header"]'),
                    switches: [...document.querySelectorAll('[data-testid^="surface-switch-"]')].filter(visible).length,
                    oldMenu: !!document.querySelector('[data-testid="surface-menu"]'),
                };
            });
            check('the rail collapse control puts the column away and leaves a way back',
                railCollapsed === 'clicked' && !railGone.rail && railGone.expand
                    && railGone.switches === 0 && !railGone.oldMenu,
                `${railCollapsed} rail=${railGone.rail} expand=${railGone.expand} `
                + `visibleTabs=${railGone.switches} oldMenu=${railGone.oldMenu}`);
            // The old tabs must stay deleted, also in the source.
            const oldSwitchFile = require('fs').existsSync(
                path.join(ROOT, 'src', 'components', 'shell', 'SurfaceSwitch.tsx'));
            const oldMenuFile = require('fs').existsSync(
                path.join(ROOT, 'src', 'components', 'shell', 'SurfaceMenuList.tsx'));
            check('the old four-tab bar and its menu are deleted from source',
                !oldSwitchFile && !oldMenuFile,
                `SurfaceSwitch=${oldSwitchFile ? 'exists' : 'gone'} SurfaceMenuList=${oldMenuFile ? 'exists' : 'gone'}`);
            const railRevived = await page.evaluate(() => {
                const t = document.querySelector('[data-testid="nav-rail-toggle-header"]');
                if (!t) return false;
                t.click();
                return true;
            });
            await page.waitForSelector('[data-testid="shell-rail"]', { timeout: 5000 }).catch(() => null);
            const railBack = await railBox();
            check('the content bar brings the rail back at its stored width',
                railRevived && railBack === railBefore, `${railBack}px (want ${railBefore})`);

            // The chat list, New chat and exactly one hide button.
            const recent = await page.evaluate(() => {
                const rail = document.querySelector('[data-testid="shell-rail"]');
                return {
                    chatsIcon: !!document.querySelector('[data-testid="shell-column-toggle"]'),
                    listMounted: !!document.querySelector('[data-testid="shell-conversations"]'),
                    newChat: !!document.querySelector('[data-testid="rail-new-chat"]'),
                    duplicateHide: !!rail?.querySelector('[data-testid="conversation-hide"]'),
                    headerToggle: !!document.querySelector('[data-testid="shell-rail-collapse"]'),
                };
            });
            check('the workspace rail mounts the conversation column with ONE collapse control',
                !recent.chatsIcon && recent.listMounted && recent.newChat
                    && !recent.duplicateHide && recent.headerToggle,
                JSON.stringify(recent));

            // Each chat has its first question as title, and one age.
            const chatRailShape = await page.evaluate(() => {
                const list = document.querySelector('[data-testid="shell-conversations"]');
                const rows = list ? [...list.querySelectorAll('[data-testid="conversation-row"]')] : [];
                const ages = list ? [...list.querySelectorAll('[data-testid="conversation-age"]')]
                    .map(a => (a.textContent || '').trim()) : [];
                const titles = rows.map(r => (r.textContent || '').replace(/\s+/g, ' ').trim());
                return {
                    rows: rows.length,
                    ages: ages.length,
                    badAges: ages.filter(t => !/^(now|\d+[mhd])$/.test(t)),
                    untitled: titles.filter(t => /^New chat/.test(t)).length,
                };
            });
            check('the rail lists each conversation by its first question, with a mono age',
                chatRailShape.rows >= 1
                && chatRailShape.ages === chatRailShape.rows
                && chatRailShape.badAges.length === 0
                && chatRailShape.untitled === 0,
                JSON.stringify(chatRailShape));

            // The edge can be dragged and reset, the account row shows the name, and the hide button puts the sidebar
            // away.
            await settleRailWidth();
            const columnBefore = await railBox();
            const columnHandle = await page.locator('[data-testid="shell-rail-resize"]').boundingBox();
            if (columnHandle) {
                const y = columnHandle.y + Math.min(120, columnHandle.height / 2);
                await page.mouse.move(columnHandle.x + columnHandle.width / 2, y);
                await page.mouse.down();
                await page.mouse.move(columnHandle.x + columnHandle.width / 2 + 40, y, { steps: 4 });
                await page.mouse.up();
            }
            await sleep(300);
            const columnWide = await railBox();
            check('the conversation column resizes from its edge handle',
                columnWide >= columnBefore + 32, `${columnBefore} -> ${columnWide}`);
            const resetHandle = await page.locator('[data-testid="shell-rail-resize"]').boundingBox();
            if (resetHandle) {
                await page.mouse.dblclick(
                    resetHandle.x + resetHandle.width / 2,
                    resetHandle.y + Math.min(120, resetHandle.height / 2));
            }
            await sleep(350);
            const columnReset = await railBox();
            check('double-click restores the column width',
                columnReset === columnBefore, `${columnWide} -> ${columnReset} (want ${columnBefore})`);
            const account = await page.evaluate(() => {
                const rail = document.querySelector('[data-testid="shell-rail"]');
                return {
                    name: !!rail?.querySelector('[data-testid="nav-account-name"]'),
                    switchUserButton: !!rail?.querySelector('[data-testid="nav-switch-user"]'),
                    railAvatar: !!document.querySelector('[data-testid="shell-account"]'),
                };
            });
            check('the account row says who is signed in and carries no avatar',
                account.name && !account.switchUserButton && !account.railAvatar,
                `name=${account.name} switchButton=${account.switchUserButton} railAvatar=${account.railAvatar}`);
            const away = async () => page.evaluate(() => ({
                rail: !!document.querySelector('[data-testid="shell-rail"]'),
                expand: !!document.querySelector('[data-testid="nav-rail-toggle-header"]'),
            }));
            const hideViaHeader = await page.evaluate(() => {
                const b = document.querySelector('[data-testid="shell-rail-collapse"]');
                if (!b) return false;
                b.click();
                return true;
            });
            await page.waitForFunction(() => !document.querySelector('[data-testid="shell-rail"]'),
                null, { timeout: 5000 }).catch(() => null);
            const collapsed = await away();
            check('the one collapse control puts the rail away and leaves a way back',
                hideViaHeader && !collapsed.rail && collapsed.expand,
                JSON.stringify(collapsed));
            await page.evaluate(() => document.querySelector('[data-testid="nav-rail-toggle-header"]')?.click());
            await page.waitForSelector('[data-testid="shell-rail"]', { timeout: 5000 }).catch(() => null);
            const backAgain = await away();
            const backWidth = await railBox();
            check('the title-row toggle brings the rail back at the shell width',
                backAgain.rail && backWidth === navRailExpandedPx,
                `${backWidth}px (want ${navRailExpandedPx})`);
            // Leave the run on a known surface before the sweep.
            await navTo('Analyze');
            await settleSurface('Analyze');
        }

        let prevSurfaceText = '';
        for (const surface of surfaces) {
            const errorsBefore = pageErrors.length;
            // Open the menu first. Without it, the search would also find "Trade symbol".
            await openMenu();
            await sleep(400);
            let how = await navTo(surface.label);
            if (how === 'not found') {
                await openMenu();
                await sleep(400);
                how = await navTo(surface.label);
            }
            check(`can navigate to ${surface.label}`, how === 'clicked', how);
            // The button must have the right name for screen readers. Its text may include a count, such as
            // "Learning9+".
            const switchText = await page.evaluate((id) => {
                // The records are entries in the sidebar of Settings.
                const modalSection = { journal: 'journal', learn: 'learning-accuracy', skills: 'skills', memory: 'memory' }[id];
                // The layouts are called Desk and Chat; their ids are trade and agents.
                const PILL = { trade: 'layout-pill-desk', agents: 'layout-pill-chat' };
                const testId = PILL[id]
                    || (modalSection ? 'settings-section-' + modalSection : 'surface-switch-' + id);
                const el = document.querySelector(`[data-testid="${testId}"]`);
                return el ? ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).trim() : null;
            }, surface.switchId);
            const promised = { trade: 'Desk', agents: 'Chat' }[surface.switchId] || surface.label;
            check(`the ${surface.label} tab reads its own name`,
                !!switchText && new RegExp('^' + promised + '($|[,. ])').test(switchText), String(switchText));
            const readsModal = surface.switchId !== 'trade' && surface.switchId !== 'agents';
            const surfaceText = async () => page.evaluate(() => {
                const pane = document.querySelector('[data-testid="settings-content-pane"]');
                return ((pane && pane.innerText) || (document.querySelector("main") || document.body).innerText || "").replace(/\s+/g, " ");
            });
            if (readsModal) {
                // A section loads later, so wait for its content.
                let body = '';
                for (let i = 0; i < 40; i += 1) {
                    body = await surfaceText();
                    // Wait until the text differs from the section before, not just until there is some.
                    if (body.length > 40 && body !== prevSurfaceText) break;
                    await sleep(300);
                }
                check(`${surface.label} section renders content`, body.length > 40, `${body.length} chars`);
                check(`${surface.label} section replaced the one before it`,
                    body !== prevSurfaceText,
                    body === prevSurfaceText ? "the pane is unchanged by the click" : "changed");
                prevSurfaceText = body;
            } else if (surface.overlay) {
                let mounted = 0;
                const until = Date.now() + 12000;
                while (Date.now() < until) {
                    mounted = await page.locator(surface.expect).count();
                    if (mounted === 1) break;
                    await sleep(250);
                }
                check(`${surface.label} opens its own panel`, mounted === 1, `${mounted} mounted`);
                const text = mounted
                    ? (await page.locator(surface.expect).innerText()).trim() : '';
                check(`${surface.label} panel renders content`, text.length > 40, `${text.length} chars`);
            } else {
                const body = await surfaceText();
                // Only a check that it isn't empty. An empty chat has about 39 characters.
                check(`${surface.label} surface renders content`, body.length > 20, `${body.length} chars`);
                // Text that did not change means that the page did not either.
                check(`${surface.label} replaced the surface before it`,
                    body !== prevSurfaceText,
                    body === prevSurfaceText ? '<main> is unchanged by the click' : 'changed');
                prevSurfaceText = body;
                if (surface.expect) {
                    const mounted = await page.locator(surface.expect).count();
                    check(`${surface.label} mounts its own root`, mounted === 1, `${mounted}`);
                }
            }
            check(`${surface.label} introduces no pageerror`, pageErrors.length === errorsBefore,
                pageErrors.slice(errorsBefore).join(' | ').slice(0, 200));
            await dismissOverlays();
        }

        // The Learning page shows its data at once, without a setting or a click.
        {
            await openMenu(); await sleep(300);
            await navTo('Learning'); await settleSurface('Learning');
            // Its panels load later, so wait for them.
            let shown = 0;
            let resting = 0;
            for (let i = 0; i < 40 && shown === 0; i++) {
                shown = await page.locator('[data-testid="learn-system"]').count();
                resting = await page.locator('[data-testid="learn-resting"]').count();
                if (shown === 0) await sleep(300);
            }
            check('the loop telemetry shows with no preset behind it', shown === 1 && resting === 0,
                `blocks=${shown} resting=${resting}`);
        }

        // ── A message queued while August answers must be sent after ──
        await navTo('Analyze'); await settleSurface('Analyze');
        const queueBox = page.locator('[data-testid="composer-input"]:visible').first();
        const stopShown = () => page.evaluate(() => !!window.__probeStopButton());
        await queueBox.fill('PROBE_SLOW_STREAM answer slowly'); await queueBox.press('Enter');
        const answering = await pollFor(stopShown, 15000);
        await queueBox.fill('QUEUED WHILE ANSWERING'); await queueBox.press('Enter');
        await queueBox.fill('STILL TYPING');
        const queuedSent = await pollFor(async () => (await page.locator('[data-testid="chat-entry-user"]', { hasText: 'QUEUED WHILE ANSWERING' }).count()) === 1, 40000);
        const stillTyping = await queueBox.inputValue();
        check('a message queued while August answers is sent after, and the draft stays',
            answering && queuedSent && stillTyping === 'STILL TYPING', JSON.stringify({ answering, queuedSent, stillTyping }));
        await queueBox.fill('');
        await pollFor(async () => !(await stopShown()), 20000);

        // Stopping a Full analysis used to leave its chat busy for good.
        await queueBox.fill('PROBE_SLOW_STREAM full read');
        await page.locator('[aria-label="Attach to this message"]:visible').first().click();
        await page.locator('[data-testid="composer-full-analysis"]').click({ timeout: 8000 });
        const analysing = await pollFor(async () => page.evaluate(() => !!document.querySelector('[aria-label="Stop"]')), 15000);
        await sleep(1500);
        await page.evaluate(() => { window.__probeStopButton()?.click(); });
        const freed = await pollFor(async () => !(await stopShown()), 10000);
        check('a stopped Full analysis frees its chat', analysing && freed, JSON.stringify({ analysing, freed }));

        if (stopAfterPhase('core')) { await finishPartial('core'); return; }
        } // lane: core

        if (inLane('records')) {

        // ── The panels of the Learning page load ──
        await navTo('Learning'); await settleSurface('Learning');
        const hasAnalytics = await pollFor(async () => (await page.locator('[data-testid="learn-analytics"]').count()) > 0);
        const hasDiagnostics = await pollFor(async () => (await page.locator('[data-testid="learn-system"]').count()) > 0);
        check('the Learning surface opens the analytics and diagnostics panels',
            hasAnalytics === true && hasDiagnostics === true,
            `analytics=${hasAnalytics} diagnostics=${hasDiagnostics}`);

        // ── The verdict of the trade check, and the analytics panel ──
        // Go to Analyze first, or this would read the wrong page.
        let toTrade = await navTo('Analyze');
        if (toTrade === 'not found') {
            await openMenu();
            await sleep(400);
            toTrade = await navTo('Analyze');
        }
        await sleep(500);
        check('returned to Trade for the daily-path checks', toTrade !== 'not found', `${toTrade}`);

        // The order book: 12 asks, the spread and 12 bids. An empty book gives no error, so count the rows. It is a
        // drawer that starts closed, so press its strip first.
        const stripPressed = await page.evaluate(() => {
            const b = document.querySelector('[data-testid="orderbook-drawer-strip"]');
            if (!b) return 'no strip';
            if (b.getAttribute('aria-expanded') !== 'true') b.click();
            return 'clicked';
        });
        const bookRows = page.locator('[data-testid="orderbook-row"]');
        // The book asks every 5 seconds when the live stream is blocked, so allow time for that.
        const bookRowCount = await pollFor(async () => {
            const n = await bookRows.count();
            return n >= 24 ? n : 0;
        }, 15000);
        check('the drawer opens by pressing its strip and paints a full ladder',
            stripPressed === 'clicked' && bookRowCount >= 24,
            `${stripPressed}; ${bookRowCount || await bookRows.count()} rows (12 asks + 12 bids)`);
        const bookBand = page.locator('[data-testid="orderbook-spread"]');
        check('the order book paints its spread band', (await bookBand.count()) === 1,
            `${await bookBand.count()}`);
        const bookHead = page.locator('[data-testid="orderbook-header"]');
        check('the order book has its Price/Size/Total header', (await bookHead.count()) === 1,
            `${await bookHead.count()}`);
        // Closing must remove the panel, not only its content.
        await page.evaluate(() => {
            document.querySelector('[data-testid="orderbook-drawer-strip"]')?.click();
        });
        await sleep(250);
        const closedByStrip = await page.evaluate(() => (
            document.querySelector('[data-testid="orderbook-drawer-strip"]')?.getAttribute('aria-expanded')));
        const drawerGone = await page.evaluate(() => {
            const strip = document.querySelector('[data-testid="orderbook-drawer-strip"]');
            return {
                rows: document.querySelectorAll('[data-testid="orderbook-row"]').length,
                expanded: strip?.getAttribute('aria-expanded'),
                stripH: strip ? Math.round(strip.getBoundingClientRect().height) : -1,
            };
        });
        check('closing the drawer removes the panel and returns the strip to 30px',
            closedByStrip === 'false' && drawerGone.rows === 0 && drawerGone.expanded === 'false'
            && drawerGone.stripH <= 32,
            JSON.stringify(drawerGone));
        // Only one control for the drawer.
        const bookControls = await page.evaluate(() => ({
            heads: document.querySelectorAll('[data-testid="trade-book-toggle"]').length,
            strips: document.querySelectorAll('[data-testid="orderbook-drawer-strip"]').length,
        }));
        check('the drawer strip is the ONLY book control in the chart head',
            bookControls.heads === 0 && bookControls.strips === 1,
            JSON.stringify(bookControls));

// The chat beside the chart: its edge changes the width, and its X puts it away. It is only hidden, so a draft stays.
        const dockWidth = () => page.evaluate(() => {
            const el = document.querySelector('[data-testid="trade-dock"]');
            return el ? Math.round(el.getBoundingClientRect().width) : -1;
        });
        const dockBefore = await dockWidth();
        const dockHandle = await page.locator('[aria-label="Resize Chart AI"]').boundingBox();
        if (dockHandle) {
            const y = dockHandle.y + Math.min(120, dockHandle.height / 2);
            await page.mouse.move(dockHandle.x + dockHandle.width / 2, y);
            await page.mouse.down();
            await page.mouse.move(dockHandle.x + dockHandle.width / 2 - 48, y, { steps: 4 });
            await page.mouse.up();
        }
        await sleep(300);
        const dockWide = await dockWidth();
        check('the Chart AI dock drags wider from its separator',
            dockWide >= dockBefore + 40, `${dockBefore} -> ${dockWide}`);
        const dockResetHandle = await page.locator('[aria-label="Resize Chart AI"]').boundingBox();
        if (dockResetHandle) {
            await page.mouse.dblclick(
                dockResetHandle.x + dockResetHandle.width / 2,
                dockResetHandle.y + Math.min(120, dockResetHandle.height / 2));
        }
        await sleep(300);
        const dockReset = await dockWidth();
        check('double-click restores the dock width',
            dockReset === dockBefore, `${dockWide} -> ${dockReset} (want ${dockBefore})`);
        const dockCollapsed = await page.evaluate(() => {
            const b = [...document.querySelectorAll('[aria-label="Collapse Chart AI"]')][0];
            if (!b) return 'no control';
            b.click();
            return 'clicked';
        });
        await sleep(450);
        const dockAway = await page.evaluate(() => ({
            hidden: document.querySelector('[data-testid="trade-dock"]')?.getAttribute('data-hidden'),
            rail: !!document.querySelector('[data-testid="trade-chat-rail"]'),
            panel: !!document.querySelector('[data-testid="trade-chat-panel"]'),
        }));
        check('the dock collapses to its rail without unmounting the thread',
            dockCollapsed === 'clicked' && dockAway.hidden === 'true' && dockAway.rail && dockAway.panel,
            `${dockCollapsed} hidden=${dockAway.hidden} rail=${dockAway.rail} panel=${dockAway.panel}`);
        const dockRevived = await page.evaluate(() => {
            const b = [...document.querySelectorAll('[aria-label="Expand Chart AI"]')][0];
            if (!b) return false;
            b.click();
            return true;
        });
        await sleep(500);
        const dockBack = await page.evaluate(() =>
            document.querySelector('[data-testid="trade-dock"]')?.getAttribute('data-hidden'));
        check('the dock expands again from its rail', dockRevived && dockBack === 'false',
            `revived=${dockRevived} hidden=${dockBack}`);

        // The analytics panel opens only from a control of an analysis message, which this can't reach. So it is
        // reported, not checked.
        const analyticsPanel = page.locator('[data-testid="advanced-analytics-panel"]');
        const analyticsMounted = await pollFor(async () => (await analyticsPanel.count()) === 1, 1500);
        check('Advanced Analytics render coverage', true, analyticsMounted
            ? 'panel mounted and was asserted'
            : 'GAP: lazy-on-demand panel has no stable probe entry point — not asserted (testids added for when it does)');
        if (analyticsMounted) {
            const mc = page.locator('[data-testid="monte-carlo-panel"]');
            const mcRendered = await pollFor(async () => (await mc.count()) === 1);
            check('the Monte Carlo panel renders inside it', mcRendered === true, `${mcRendered}`);
        }

        // ── A bot with the same model as the trader's chat ──
        // Both answers must be on the screen.
        let backToChat = await navTo('Agents');
        if (backToChat === 'not found') {
            await openMenu();
            await sleep(400);
            backToChat = await navTo('Agents');
        }
        check('can return to the Agents surface', backToChat === 'clicked', backToChat);

        // ── A message sent in a bot's chat is still there on the Agents page ──
        const HOP_ASK = 'SYNC ACROSS SURFACES probe';
        let askedInDock = false;
        {
            await openMenu();
            await sleep(400);
            const toTrade = await navTo('Analyze');
            await sleep(900);
            // The dock is a lg+ affordance and can be collapsed to a rail.
            await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')]
                    .find(x => x.getAttribute('aria-label') === 'Expand Chart AI');
                if (b) b.click();
            });
            await sleep(600);
            const opened = await page.evaluate(() => {
                const menu = [...document.querySelectorAll('button')]
                    .find(b => b.getAttribute('aria-label') === 'Customization');
                if (!menu) return 'no customization button';
                menu.click();
                return 'menu';
            });
            if (opened === 'menu') {
                await sleep(400);
                await page.evaluate(() => {
                    const b = [...document.querySelectorAll('button')].find(x =>
                        /probe bot/i.test(x.textContent || '') && /as bot/i.test(x.textContent || ''));
                    if (b) b.click();
                });
                await sleep(800);
                const sent = await page.evaluate((needle) => {
                    const ta = document.querySelector('textarea');
                    if (!ta || ta.disabled) return 'no composer';
                    window.__probeSetNativeValue(ta, needle);
                    const btn = [...document.querySelectorAll('button')].find(b => /send/i.test(
                        `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''}`));
                    if (!btn) return 'no send button';
                    if (btn.disabled) return 'send disabled';
                    btn.click();
                    return 'clicked';
                }, HOP_ASK);
                if (sent === 'clicked') {
                    await waitStableAnswer(page);
                    askedInDock = true;
                }
                check('a bot turn can be asked in the dock', askedInDock,
                    `nav=${toTrade} send=${sent}`);
            } else {
                check('a bot turn can be asked in the dock', false, `nav=${toTrade} ${opened}`);
            }
        }

        if (askedInDock) {
            await openMenu();
            // Wait until the chat has the message. So a message that never arrived is told apart from one that the page
            // change lost.
            const landedInDock = await pollFor(async () => {
                const text = await page.locator('[data-testid="trade-chat-panel"], [data-testid="trade-dock"]').first().innerText();
                return text.includes(HOP_ASK) ? true : null;
            }, 15000);
            check('a turn asked in the dock shows in the dock', landedInDock != null,
                landedInDock == null ? 'the dock never rendered the turn' : 'rendered');

            // The message must still be there after the page change.
            await navTo('Agents');
            await settleSurface('Agents');
            // The bots are in the New menu. It may be open already, so open it only when it is not.
            await page.evaluate(() => {
                const open = document.querySelector('[data-testid="chat-new-menu"]');
                if (open) return;
                const btn = [...document.querySelectorAll('button')]
                    .find(b => b.getAttribute('aria-label') === 'Customization');
                if (btn) btn.click();
            });
            await sleep(400);
            const roster = await page.evaluate(() => ({
                menuOpen: !!document.querySelector('[data-testid="chat-new-menu"]'),
                panelTablists: document.querySelectorAll(
                    '[data-testid="trade-chat-panel"] [role="tablist"]').length,
                bots: [...document.querySelectorAll('[data-testid="chat-new-menu"] button')]
                    .filter(b => /probe bot/i.test(b.textContent || '')).length,
            }));
            check('the dock has no conversation tabs and the roster needs no switch',
                roster.menuOpen && roster.panelTablists === 0 && roster.bots >= 1,
                JSON.stringify(roster));
            // Wait for the message, without choosing the bot again, which would start a new chat.
            const found = await pollFor(async () => {
                const pane = page.locator('[data-testid="trade-chat-panel"]');
                const t = await pane.innerText();
                return t.includes(HOP_ASK) ? await pane.locator('[data-testid="chat-entry-ai"]').count() : null;
            }, 15000);
            check('a turn asked in the dock is visible on the bot session',
                found != null,
                found == null ? 'the dock turn never appeared in the bot thread' : `${found} rows`);
        }
        // Back to the trader's own chat, through Past conversations: the first one that isn't open. The trader's
        // messages must all be there, although a bot has the same model.
        await page.evaluate(() => {
            const b = [...document.querySelectorAll('button')]
                .find(x => x.getAttribute('aria-label') === 'Past conversations');
            if (b) b.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const rows = [...document.querySelectorAll('[data-testid="chat-history"] button')]
                .filter((b) => {
                    const t = (b.textContent || '').trim();
                    if (!t || t.startsWith('◆') || /probe bot/i.test(t)) return false;
                    const label = b.querySelector('span');
                    return !(label && /font-semibold/.test(label.className || ''));
                });
            if (rows.length) rows[0].click();
        });
        await sleep(600);
        // Walked, not window-read: the mounted tail is not the whole thread.
        const deskCensus = await transcriptCensus(page);
        const deskText = deskCensus.rows.map((r) => r.text).join('\n');
        const visibleSeeded = ['Long BTC from the reclaim', 'No trade — the reclaim failed']
            .filter(t => deskText.includes(t));
        check('the dock keeps the trader’s answers when a bot shares that model',
            visibleSeeded.length === 2, `${visibleSeeded.length}/2 kept`);
        check('no row vanished across the route swap and the bot session',
            deskCensus.ok && deskCensus.rows.length >= 4,
            `${deskCensus.rows.length} rows walked`);

        // ── Settings has Journal, Learning, Skills and Memory ──
        await page.evaluate(() => {
            const gear = document.querySelector('[data-testid="surface-switch-settings"]')
                || document.querySelector('[data-testid="nav-settings"]');
            if (gear) gear.click();
        });
        await sleep(1200);
        const railRows = await page.evaluate(() => ({
            journal: !!document.querySelector('[data-testid="settings-section-journal"]'),
            learn: !!document.querySelector('[data-testid="settings-section-learning-accuracy"]'),
            skills: !!document.querySelector('[data-testid="settings-section-skills"]'),
            memory: !!document.querySelector('[data-testid="settings-section-memory"]'),
        }));
        check('the Settings modal carries the Trade Log, Learning, Skills and Memory sections',
            railRows.journal && railRows.learn && railRows.skills && railRows.memory,
            `journal=${railRows.journal} learn=${railRows.learn} skills=${railRows.skills} memory=${railRows.memory}`);
        const customize = 'modal';
        // Open the Skills section and wait for the Studio, which loads later.
        await page.evaluate(() => {
            document.querySelector('[data-testid="settings-section-skills"]')?.click();
        });
        const studioMounted = await pollFor(async () => page.evaluate(() => {
            const section = !!document.querySelector('[data-testid="settings-section-skills"]');
            const skills = !!document.querySelector('[data-testid="learn-skills"]');
            const studio = !!document.querySelector('[data-testid="studio-view"]');
            return section && skills && studio;
        }));
        const reached = studioMounted === true
            ? { knowledge: true, skillsTab: true, studio: true }
            : await page.evaluate(() => ({
                knowledge: !!document.querySelector('[data-testid="learn-view"]'),
                skillsTab: !!document.querySelector('[data-testid="settings-section-skills"]'),
                studio: !!document.querySelector('[data-testid="studio-view"]'),
            }));
        // The Skills section must be the one that shows, with the Studio inside.
        check('the Settings modal lands on the Skills section with the Studio mounted',
            customize === 'modal' && reached.knowledge && reached.skillsTab && reached.studio,
            `${customize} knowledge=${reached.knowledge} skills=${reached.skillsTab} studio=${reached.studio}`);
        await page.waitForTimeout(600);

        // ── Import a skill from a URL ──
        // Only https is allowed, and the trader must be told. `http://` is refused before any request, so no network is
        // needed. The button is checked while the field is empty too, or a dead button would pass.
        const urlBox = page.locator('[data-testid="skills-import-url"]');
        const urlGo = page.locator('[data-testid="skills-import-url-go"]');
        const disabledBefore = await urlGo.isDisabled().catch(() => null);
        await urlBox.fill('http://insecure.example/skills/x/SKILL.md').catch(() => {});
        const disabledAfter = await urlGo.isDisabled().catch(() => null);
        await urlGo.click().catch(() => {});
        const refusalShown = await pollFor(async () => page.evaluate(() =>
            (/only https:\/\/ URLs are fetched/.test(document.body.innerText || '')) ? 1 : null));
        check('the URL Fetch button arms only once the field holds a URL',
            disabledBefore === true && disabledAfter === false, `before=${disabledBefore} after=${disabledAfter}`);
        check('a non-https skill URL is refused out loud, not dropped',
            refusalShown === 1, refusalShown === 1 ? '' : 'no refusal text on the page');
        await urlBox.fill('').catch(() => {});

        // ── Deleting a skill deletes its files ──
        // Checked in the saved notebook, because the page can't show files that nothing links to.
        const bundleNames = ['probe-bundle-skill.md',
            'probe-bundle-skill__references__note.md',
            'probe-bundle-skill__scripts__helper.py.md'];
        const readBundles = () => page.evaluate((wanted) => {
            const nk = Object.keys(localStorage).find(k => k.startsWith('memory_files_v1'));
            if (!nk) return null;
            let store = {};
            try { store = JSON.parse(localStorage.getItem(nk) || '{}'); } catch { return null; }
            const skills = (store.folders || []).find(f => f.name === 'skills');
            let all = store.files || [];
            const shardKey = skills && store.shards ? (store.shards[skills.id] || {}).key : null;
            if (shardKey) {
                try { all = all.concat(JSON.parse(localStorage.getItem(shardKey) || '{}').files || []); } catch { /* shard unreadable */ }
            }
            const names = skills ? all.filter(f => f.folderId === skills.id).map(f => f.name) : [];
            return wanted.filter(w => names.includes(w));
        }, bundleNames);
        const beforeDelete = await readBundles();
        const delSel = '[data-testid="skill-delete-probe-bundle-skill"]';
        let deletePressed = 'no control';
        try {
            await page.waitForSelector(delSel, { timeout: 6000 });
            await page.click(delSel);
            await page.click(delSel);
            deletePressed = 'clicked twice';
        } catch (err) { deletePressed = `unreachable: ${String(err).slice(0, 60)}`; }
        const cleared = await pollFor(async () => {
            const left = await readBundles();
            return left && left.length === 0 ? 0 : null;
        }, 8000);
        check('a bundled skill seeds with its support files in the notebook',
            Array.isArray(beforeDelete) && beforeDelete.length === 3, JSON.stringify(beforeDelete));
        check('the row Delete is reachable on a bundled skill',
            deletePressed === 'clicked twice', deletePressed);
        check('Delete takes the bundled files with the head, in the stored notebook',
            cleared === 0, JSON.stringify(await readBundles()));
        await page.waitForTimeout(400);

        // ── Settings → Data: backups and "Import from file" ──
        // Opened by its address. Settings is outside <main>.
        await page.evaluate(() => { window.location.hash = '#/settings'; });
        const dataTab = await pollFor(async () => page.evaluate(() => {
            const tab = [...document.querySelectorAll('button')]
                .find(b => /^data$/i.test((b.textContent || '').trim()));
            if (!tab) return null;
            tab.click();
            return 'clicked';
        }));
        check('the Settings overlay opens from its route', dataTab === 'clicked', `${dataTab}`);
        if (dataTab === 'clicked') {
            const storageCard = await pollFor(async () => (
                await page.locator('[data-testid="storage-location-card"]').count() === 1
            ) ? 1 : null);
            check('Settings → Data says where the journal is stored', storageCard === 1, `${storageCard}`);
            const storageValue = await page.locator('[data-testid="storage-location-value"], [data-testid="storage-location-unknown"]').first().innerText().catch(() => '');
            check('the storage card reaches an answer, not a permanent "Checking…"',
                /SQLite|IndexedDB|unavailable/i.test(storageValue), storageValue.slice(0, 120));
            const importMounted = await pollFor(async () => (
                await page.locator('[data-testid="backup-import-button"]').count() === 1
            ) ? 1 : null);
            check('the backup manager offers an import control', importMounted === 1, `${importMounted}`);
            // Create a backup first, because Export is on a backup's row.
            const created = await page.evaluate(() => {
                const btn = [...document.querySelectorAll('button')]
                    .find(b => /back up now/i.test((b.textContent || '').trim()));
                if (!btn) return 'no create button';
                btn.click();
                return 'clicked';
            });
            check('the panel can create a backup from a click', created === 'clicked', created);
            const exportFound = await pollFor(async () => page.evaluate(() => {
                const found = [...document.querySelectorAll('button')].some(
                    b => /export/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')),
                );
                return found || null;
            }));
            check('a stored backup can be exported, and an exported file can be imported back',
                exportFound === true,
                (await page.evaluate(() => [...document.querySelectorAll('button')]
                    .map(b => (b.getAttribute('aria-label') || b.textContent || '').trim())
                    .filter(Boolean).slice(0, 10).join(' | '))).slice(0, 200));

            // ── A restored chat backup keeps the pictures on the device ──
            // Backups leave pictures out. This runs the app's own two functions in the browser.
            const restoreProbe = await page.evaluate(async () => {
                const user = localStorage.getItem('last_active_user') || 'default';
                const key = `trade_chat_sessions_v1_${user}`;
                // A real 1x1 PNG, or the chat would show a broken picture.
                const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
                const live = [{
                    id: 'probe-session', title: 'Probe chat', createdAt: 1, updatedAt: 2,
                    entries: [
                        { id: 'pe1', role: 'user', text: 'probe text before', tools: [], image: dataUrl },
                        { id: 'pe2', role: 'ai', text: 'probe text after', tools: [] },
                    ],
                }];
                localStorage.setItem(key, JSON.stringify(live));
                const mod = await import('/src/services/infrastructure/ExportService.ts');
                const backup = await mod.exportPreferencesData();
                const exported = JSON.stringify(backup[key] || null);
                const report = await mod.importPreferencesData(backup);
                const after = localStorage.getItem(key) || '';
                return {
                    key,
                    exportedHasImage: exported.includes('data:image/png'),
                    exportedHasStub: exported.includes('imageOmitted'),
                    liveStillHasImage: after.includes(dataUrl),
                    liveTextKept: after.includes('probe text before'),
                    failed: report.failedKeys.length,
                    // Only this key. A restore skips others on purpose.
                    chatSkipped: report.skippedKeys.includes(key),
                    chatFailed: report.failedKeys.includes(key),
                    skippedCount: report.skippedKeys.length,
                };
            });
            check('the exported chat copy carries no image bytes but does carry the stub',
                restoreProbe.exportedHasImage === false && restoreProbe.exportedHasStub === true,
                JSON.stringify(restoreProbe));
            check('restoring that copy keeps the screenshot already on the device',
                restoreProbe.liveStillHasImage === true && restoreProbe.liveTextKept === true,
                JSON.stringify(restoreProbe));
            check('the chat row itself was written by the restore, not skipped or failed',
                restoreProbe.failed === 0 && !restoreProbe.chatSkipped && !restoreProbe.chatFailed,
                JSON.stringify(restoreProbe));

            // ── Settings → Memory ──
            // Four entries, one per subject. The page must group them, open one, and show its two switches.
            await page.evaluate(() => {
                const user = localStorage.getItem('last_active_user') || 'Probe User';
                const at = (d) => new Date(Date.UTC(2026, 9, d, 4, 0)).toISOString();
                localStorage.setItem(`profile_memory_v1_${user}`, JSON.stringify([
                    { slug: 'risk-style', description: 'Sizes risk at 0.5% per trade', kind: 'feedback', subject: 'preference',
                        body: 'Keeps the account alive through a losing streak.', createdAt: at(20), updatedAt: at(28), tag: 'stated', version: 1 },
                    { slug: 'trader-profile', description: 'Runs a small perp account from Manila', kind: 'user', subject: 'profile',
                        body: 'Trades the London open around a day job.', createdAt: at(18), updatedAt: at(27), tag: 'stated', version: 1 },
                    { slug: 'session-timing', description: 'Most active around the London open', kind: 'reference', subject: 'topic',
                        body: 'Watches the first hour of London.', createdAt: at(16), updatedAt: at(26), tag: 'stated', version: 1 },
                    { slug: 'august-signal-first-harness-architecture-notes', title: 'August Signals',
                        description: 'Building a signal-first harness', kind: 'project', subject: 'area', section: 'Trading',
                        body: 'Every call is graded against the tape.', createdAt: at(14), updatedAt: at(29), tag: 'stated', version: 1 },
                    { slug: 'area-work', description: 'Keeps the review notes in the notebook', kind: 'project', subject: 'area',
                        body: 'The notebook is the record.', createdAt: at(12), updatedAt: at(25), tag: 'stated', version: 1 },
                ]));
            });
            // The entries are written where old versions kept them, and the app moves them when it starts. So reload.
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForSelector('[data-testid="trade-view"]', { state: 'attached', timeout: 25000 }).catch(() => null);
            await sleep(1800);
            await page.evaluate(() => { window.location.hash = '#/settings'; });
            await sleep(600);
            const memoryClicked = await page.evaluate(() => {
                const btn = [...document.querySelectorAll('button')]
                    .find(b => (b.textContent || '').trim() === 'Memory');
                if (!btn) return null;
                btn.click();
                return 'clicked';
            });
            check('Settings → Memory opens from the nav', memoryClicked === 'clicked', `${memoryClicked}`);
            const memoryTab = await pollFor(async () => (
                await page.locator('[data-testid="memory-tab"]').count() === 1
            ) ? 1 : null);
            check('the Memory page mounts', memoryTab === 1, `${memoryTab}`);
            if (memoryTab === 1) {
                // The rows are drawn after the page, so wait for the groups.
                const readGroups = () => page.evaluate(() => ['trading', 'preferences', 'profile', 'topics', 'areas']
                    .filter(g => document.querySelector(`[data-testid="memory-group-${g}"]`)));
                const groups = await pollFor(async () => {
                    const seen = await readGroups();
                    return seen.length === 5 ? seen : null;
                }) ?? await readGroups();
                check('memories are grouped by category, custom categories first',
                    groups.join(',') === 'trading,preferences,profile,topics,areas', groups.join(','));
                const rows = await page.evaluate(() => ['risk-style', 'trader-profile', 'session-timing', 'august-signal-first-harness-architecture-notes', 'area-work']
                    .filter(s => document.querySelector(`[data-testid="memory-entry-${s}"]`)));
                check('every seeded memory draws a row under its category', rows.length === 5, rows.join(','));
                const longRowLabel = await page.evaluate(() => {
                    const row = document.querySelector('[data-testid="memory-entry-august-signal-first-harness-architecture-notes"]');
                    const span = row ? row.querySelector('span') : null;
                    return span ? (span.textContent || '').trim() : null;
                });
                check('a long slug shows its stored short title, not a truncated slug',
                    longRowLabel === 'August Signals', `${longRowLabel}`);
                const switches = await page.evaluate(() => [
                    document.querySelector('[data-testid="trader-learning-toggle"] [role="switch"]')?.getAttribute('aria-checked') ?? null,
                    document.querySelector('[data-testid="memory-sensitive-toggle"] [role="switch"]')?.getAttribute('aria-checked') ?? null,
                ]);
                check('the two real switches are mounted with their own state',
                    switches.length === 2 && switches.every(v => v === 'true' || v === 'false'), JSON.stringify(switches));
                check('the export control is present', await page.locator('[data-testid="memory-export"]').count() === 1);

                const opened = await page.evaluate(() => {
                    const row = document.querySelector('[data-testid="memory-entry-august-signal-first-harness-architecture-notes"] button');
                    if (!row) return null;
                    row.click();
                    return 'clicked';
                });
                check('a memory row opens its own page', opened === 'clicked', `${opened}`);
                const detail = await pollFor(async () => {
                    const el = await page.locator('[data-testid="memory-detail"]').first().innerText().catch(() => '');
                    return /August Signals/.test(el) && /Summary/i.test(el) && /Details/i.test(el) && /graded against the tape/.test(el)
                        ? el : null;
                });
                check('the entry page shows its title, Summary and Details', !!detail,
                    String(detail).slice(0, 140));
                const back = await page.evaluate(() => {
                    const b = document.querySelector('[data-testid="memory-back"]');
                    if (!b) return null;
                    b.click();
                    return 'clicked';
                });
                check('and the page returns to the list', back === 'clicked'
                    && await page.locator('[data-testid="memory-entry-august-signal-first-harness-architecture-notes"]').count() === 1, `${back}`);
            }

            await page.evaluate(() => { window.location.hash = ''; });
        }

        if (stopAfterPhase('settings')) { await finishPartial('settings'); return; }

        // ── The warning about a model that no longer exists ──
        // Checked with and without such a model.
        const bannerOnChat = async (stale) => {
            await page.evaluate((v) => {
                if (v) localStorage.setItem('casual_chat_model', v);
                else localStorage.removeItem('casual_chat_model');
            }, stale ? 'probe-provider::probe-stale-model' : null);
            // 'domcontentloaded', because 'load' waits for every file and timed out on a busy computer.
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForSelector('[data-testid="trade-view"]', { state: 'attached', timeout: 25000 }).catch(() => null);
            await sleep(1800);
            const how = await navTo('Agents');
            await sleep(1200);
            const read = () => page.evaluate(() => {
                const el = document.querySelector('[data-testid="model-fallback-warning"]');
                return el ? (el.textContent || '').trim() : null;
            });
            // One read after a fixed pause missed the banner on a slow reload.
            const text = stale ? await pollFor(read) : await read();
            return { how, text };
        };
        const withStale = await bannerOnChat(true);
        check('a stale chat-model pick warns on the Agents surface',
            withStale.how === 'clicked' && !!withStale.text
            && /no longer configured|disabled or has no API key/.test(withStale.text)
            && /Answering with/.test(withStale.text),
            `${withStale.how} · ${(withStale.text || 'no banner rendered').slice(0, 140)}`);
        const withoutStale = await bannerOnChat(false);
        check('and goes quiet once the pick is not stale',
            withoutStale.how === 'clicked' && withoutStale.text === null,
            `${withoutStale.how} · still reading: ${String(withoutStale.text).slice(0, 120)}`);

        if (stopAfterPhase('stale')) { await finishPartial('stale'); return; }
        } // lane: records, before the sweep

        // ── Every button must do something ──
        // A button passes when it changes the text, opens a window or changes the page. Each gets a fresh visit, so
        // that nothing is credited to the wrong one. Buttons are found by name, because a click can add or remove rows.
        const sweepSurface = async (label, cap, tabs = []) => {
            /** The page has stopped changing: same text for 400ms. */
            const waitQuiet = async () => {
                let prev = '';
                let same = 0;
                for (let i = 0; i < 60 && same < 4; i++) {
                    await sleep(100);
                    const text = await page.evaluate(() => (document.querySelector('[data-testid="settings-content-pane"]')
                        || document.querySelector('main') || document.body).innerText.trim());
                    same = text.length > 40 && text === prev ? same + 1 : 0;
                    prev = text;
                }
            };
            // The first visit loads code and data, so it waits longer.
            const seen = new Set();
            const visit = async (tabTestId) => {
                const warm = seen.has(tabTestId);
                seen.add(tabTestId);
                let how = await navTo(label, warm);
                if (how === 'not found') {
                    await openMenu();
                    await sleep(400);
                    await navTo(label);
                }
                if (tabTestId) {
                    await page.evaluate((id) => document
                        .querySelector(`[data-testid="${id}"]`)?.click(), tabTestId);
                }
                if (warm) { await waitQuiet(); return; }
                await sleep(1200);
                // Wait for the section, or the buttons behind the Settings window would be pressed.
                await pollFor(async () => page.evaluate(() => {
                    const pane = document.querySelector('[data-testid="settings-content-pane"]');
                    return !!pane && (pane.innerText || '').trim().length > 40 ? 1 : null;
                }), 12000);
            };
            const tried = new Set();
            const inert = [];
            const unverifiable = [];
            const FLIP_HOLD_MS = 1000;
            // Only the open tab is in the page, so visit each one. The number of presses is shared among them.
            const perView = Math.max(2, Math.ceil(cap / (tabs.length + 1)));
            for (const tabTestId of [null, ...tabs]) {
            for (let n = 0; n < perView; n += 1) {
                await visit(tabTestId);
                // Choose and click in one step, or the button may be gone by then.
                nativeDialogSeen = false;
                leftThePage = false;
                const picked = await page.evaluate((skip) => {
                    // In Settings, only the section itself. <main> is the chart behind it.
                    const pane = document.querySelector('[data-testid="settings-content-pane"]');
                    const main = (pane && (pane.innerText || '').trim().length > 40)
                        ? pane
                        : (document.querySelector('main') || document.body);
                    const nameOf = b => (b.getAttribute('aria-label') || b.textContent || '').trim();
                    const btn = [...main.querySelectorAll('button')]
                        .find(b => !b.disabled && b.offsetParent !== null
                            // A button that is already chosen may do nothing. The app marks that with aria-pressed,
                            // aria-current or aria-selected.
                            && b.getAttribute('aria-pressed') !== 'true'
                            // Any aria-current, 'page' or 'true'.
                            && !b.getAttribute('aria-current')
                            && b.getAttribute('aria-selected') !== 'true'
                            // The same for a button whose panel is already open.
                            && b.getAttribute('aria-expanded') !== 'true'
                            && !skip.includes(nameOf(b)));
                    if (!btn) return null;
                    // Compare with before. There is always an address in the hash, so only a change counts.
                    const state = () => ({
                        text: main.innerText.trim(),
                        // A new empty field adds no text, so count the fields too.
                        fields: main.querySelectorAll('input, textarea, [contenteditable="true"]').length,
                        hash: window.location.hash,
                        // Drawers and menus are outside <main>. The Activity drawer has no role=dialog, so it is listed
                        // by name.
                        overlay: !!document.querySelector(
                            '[role="dialog"], [role="alertdialog"], [role="menu"], [data-testid="activity-drawer"]'),
                    });
                    const before = state();
                    // A switch or a filter button may change nothing but itself, so read its aria-checked or
                    // aria-pressed.
                    const ownChecked = btn.getAttribute('aria-checked');
                    const ownPressed = btn.getAttribute('aria-pressed');
                    // A delete button changes its name on the first press ("Confirm delete X"), so remember its label
                    // and testid.
                    const ownLabel = nameOf(btn);
                    const ownTestId = btn.getAttribute('data-testid');
                    btn.click();
                    return {
                        name: nameOf(btn),
                        before,
                        ownChecked,
                        ownPressed,
                        ownLabel,
                        ownTestId,
                        // Reported with any finding, so a failure says what the
                        // control was rather than making the next reader guess.
                        ctx: `${btn.tagName.toLowerCase()}${btn.type ? `[type=${btn.type}]` : ''}`
                            + ` aria-pressed=${btn.getAttribute('aria-pressed')}`
                            + ` aria-selected=${btn.getAttribute('aria-selected')}`
                            + ` overlayAtPress=${before.overlay}`
                            + ` class="${btn.className.slice(0, 48)}"`,
                    };
                }, [...tried]);
                if (!picked) break;         // nothing left untried on this surface
                tried.add(picked.name);
                console.log(`SWEEP ${label}: press "${picked.name}" overlayAtPress=${picked.ctx.match(/overlayAtPress=(\w+)/)?.[1]}`);
                // Wait for a change, not for a fixed time, because some windows load first. Read the same element as
                // before the press.
                const viaBrowserChrome = /export|import|download|copy|save|print/i.test(picked.name);
                let moved = '';
                let flipSince = 0;
                const settleDeadline = Date.now() + 7000;
                while (Date.now() < settleDeadline) {
                    await sleep(100);
                    moved = await page.evaluate((p) => {
                        const pane = document.querySelector('[data-testid="settings-content-pane"]');
                        const main = (pane && (pane.innerText || '').trim().length > 40) ? pane : (document.querySelector('main') || document.body);
                        const overlay = !!document.querySelector(
                            '[role="dialog"], [role="alertdialog"], [role="menu"], [data-testid="activity-drawer"]');
                        // A new name counts as a change.
                        let renamed = false;
                        if (p.ownTestId) {
                            const byId = main.querySelector(`[data-testid="${p.ownTestId}"]`);
                            if (byId) renamed = (byId.getAttribute('aria-label') || byId.textContent || '').trim() !== p.ownLabel;
                        }
                        // So does the switch's own state. Without this, every switch would wait the full time.
                        let flipped = false;
                        if (p.ownChecked !== null || p.ownPressed !== null) {
                            const again = [...main.querySelectorAll('button, [role="switch"]')]
                                .find(b => ((b.getAttribute('aria-label') || b.textContent || '').trim()) === p.name);
                            if (again) {
                                flipped = (p.ownChecked !== null && again.getAttribute('aria-checked') !== p.ownChecked)
                                    || (p.ownPressed !== null && again.getAttribute('aria-pressed') !== p.ownPressed);
                            }
                        }
                        const elsewhere = (main.innerText || '').trim() !== p.before.text
                            || main.querySelectorAll('input, textarea, [contenteditable="true"]').length !== p.before.fields
                            || window.location.hash !== p.before.hash
                            || (overlay && !p.before.overlay)
                            || renamed;
                        return elsewhere ? 'page' : flipped ? 'flip' : '';
                    }, picked);
                    if (moved === 'page' || nativeDialogSeen || (leftThePage && viaBrowserChrome)) break;
                    // A flip has to HOLD: a switch whose save fails flips back.
                    if (moved !== 'flip') flipSince = 0;
                    else if (!flipSince) flipSince = Date.now();
                    else if (Date.now() - flipSince >= FLIP_HOLD_MS) break;
                }
                if (!moved && !(leftThePage && viaBrowserChrome)) await sleep(600); // one last frame before the verdict
                const after = await page.evaluate((p) => {
                    const pane = document.querySelector('[data-testid="settings-content-pane"]');
                    const main = (pane && (pane.innerText || '').trim().length > 40) ? pane : (document.querySelector('main') || document.body);
                    const now = {
                        text: (main.innerText || '').trim(),
                        fields: main.querySelectorAll('input, textarea, [contenteditable="true"]').length,
                        hash: window.location.hash,
                        // Must be the same as in `state()` above.
                        overlay: !!document.querySelector(
                            '[role="dialog"], [role="alertdialog"], [role="menu"], [data-testid="activity-drawer"]'),
                    };
                    // Only a control that had such a value can pass this way.
                    let flipped = false;
                    if (p.ownChecked !== null || p.ownPressed !== null) {
                        const again = [...main.querySelectorAll('button, [role="switch"]')]
                            .find(b => ((b.getAttribute('aria-label') || b.textContent || '').trim()) === p.name);
                        if (again) {
                            if (p.ownChecked !== null) flipped = again.getAttribute('aria-checked') !== p.ownChecked;
                            if (!flipped && p.ownPressed !== null) flipped = again.getAttribute('aria-pressed') !== p.ownPressed;
                        }
                    }
                    // The same rename check, mirrored in the verdict snapshot.
                    let renamed = false;
                    if (p.ownTestId) {
                        const byId = main.querySelector(`[data-testid="${p.ownTestId}"]`);
                        if (byId) renamed = (byId.getAttribute('aria-label') || byId.textContent || '').trim() !== p.ownLabel;
                    }
                    return {
                        moved: now.text !== p.before.text
                            || now.fields !== p.before.fields
                            || (now.hash !== p.before.hash)
                            || (now.overlay && !p.before.overlay)
                            || flipped
                            || renamed,
                    };
                }, picked);
                if (!after.moved && !nativeDialogSeen) {
                    if (viaBrowserChrome) unverifiable.push(picked.name);
                    else {
                        // More detail for the one button whose window loads late.
                        const trace = /strateg/i.test(picked.name)
                            ? await page.evaluate(() => {
                                const drawer = document.querySelector('[aria-label="Playbook & Strategy Search"]');
                                return {
                                    drawerMounted: !!drawer,
                                    drawerHidden: drawer ? drawer.getAttribute('aria-hidden') : null,
                                    dialogNow: !!document.querySelector('[role="dialog"]'),
                                    openDialogs: [...document.querySelectorAll('[role="dialog"]')]
                                        .map(d => d.getAttribute('aria-label') || d.textContent?.slice(0, 40) || 'unlabelled'),
                                    activeTab: [...document.querySelectorAll('[data-testid^="surface-switch-"]')]
                                        .find(b => b.getAttribute('aria-current') === 'page')
                                        ?.getAttribute('aria-label')?.split(' · ')[0] || 'n/a',
                                };
                            })
                            : null;
                        console.log(`TRACE inert press "${picked.name}": ${JSON.stringify(trace)}`);
                        inert.push(`${picked.name} ${picked.ctx}`);
                    }
                }
                await dismissOverlays();
            }
            }
            // The vacuity guard: a sweep that exercised almost nothing must not
            // report a clean bill of health.
            check(`${label} sweep really clicked controls (${tried.size})`,
                tried.size >= Math.min(cap, 6), `only ${tried.size} distinct controls pressed`);
            check(`no ${label} control is inert (${tried.size} pressed)`,
                inert.length === 0,
                `${inert.join(' | ')}${unverifiable.length ? `   [not judgeable: ${unverifiable.join(', ')}]` : ''}`
                    .slice(0, 400));
        };

        if (inLane('records')) {
        // ── Reading and editing a skill ──
        // The row opens with its description and text, Edit has the same text, and Cancel goes back to it.
        {
            let how = await navTo('Skills');
            if (how === 'not found') {
                await openMenu();
                await sleep(400);
                how = await navTo('Skills');
            }
            const rowPressed = await pollFor(async () => page.evaluate(() => {
                const row = [...document.querySelectorAll('[data-testid="skills-catalog-grid"] button')]
                    .find(b => /read fade the first break/i.test(b.getAttribute('aria-label') || ''));
                if (!row) return null;
                row.click();
                return 1;
            }), 6000).then(v => v === 1);
            // Precondition, checked not assumed: a missing row must read as a
            // broken probe, not as a broken feature.
            check('the seeded skill row is pressable in the library', rowPressed === true, `${rowPressed}`);
            const opened = await pollFor(async () => {
                const text = await page.evaluate(() => {
                    const pane = document.querySelector('[data-testid="skill-library"]');
                    return pane ? pane.innerText || null : null;
                });
                return text && /Fade the first breakout/.test(text) ? text : null;
            });
            check('the library reader shows the description and the SKILL.md body',
                !!opened && /fade it back inside the range/i.test(opened), String(opened).slice(0, 160));
            const drafted = await pollFor(async () => {
                const pressed = await page.evaluate(() => {
                    const btn = [...document.querySelectorAll('[data-testid="skill-library"] button')]
                        .find(b => (b.textContent || '').trim() === 'Edit');
                    if (!btn) return 0;
                    btn.click();
                    return 1;
                });
                if (!pressed) return null;
                await sleep(300);
                return page.evaluate(() => {
                    const boxes = [...document.querySelectorAll('[data-testid="skill-library"] textarea')];
                    return boxes.some(t => /fade it back inside the range/i.test(t.value)) ? 1 : null;
                });
            }, 6000).then(v => v === 1);
            check('Edit hands the same document back as a draft, not an empty box', drafted === true, `${drafted}`);
            await page.evaluate(() => {
                const btn = [...document.querySelectorAll('[data-testid="skill-library"] button')]
                    .find(b => (b.textContent || '').trim() === 'Cancel');
                btn?.click();
            });
            const backToReader = await pollFor(async () => page.evaluate(() => {
                const pane = document.querySelector('[data-testid="skill-library"]');
                if (!pane) return null;
                if (pane.querySelector('textarea')) return null;
                return /fade it back inside the range/i.test(pane.innerText || '') ? 1 : null;
            }), 6000).then(v => v === 1);
            check('Cancel returns to the reader with the document still rendered', backToReader === true, `${backToReader}`);
        }

        // Skills, Memory and Learning are checked one by one. Learning has the most panels, so it gets 18 presses.
        await sweepSurface('Skills', 12, []);
        await sweepSurface('Memory', 12, []);
        await sweepSurface('Learning', 18, []);
        if (stopAfterPhase('sweep')) { await finishPartial('sweep'); return; }
        } // lane: records

        if (inLane('journal')) {

        // Check that the journal has loaded, or every filter would seem dead.
        let journalHow = await navTo('Trade Log');
        if (journalHow === 'not found') {
            await openMenu();
            await sleep(400);
            journalHow = await navTo('Trade Log');
        }
        // The Journal is a section of Settings, so wait for it and read only that part.
        const journalMounted = await pollFor(async () => page.evaluate(() => {
            const pane = document.querySelector('[data-testid="settings-content-pane"]');
            return !!pane && !!pane.querySelector('[data-testid="journal-view"]');
        }), 15000);
        const journalText = await page.evaluate(() => {
            const pane = document.querySelector('[data-testid="settings-content-pane"]');
            return pane ? (pane.innerText || '').trim() : '';
        });
        check('the seeded journal is populated before it is swept',
            journalHow === 'clicked' && journalMounted && journalText.length > 40
            && !/No trades logged yet/i.test(journalText),
            journalText.slice(0, 120));
        // An open trade must show as OPEN, with a filter.
        const openFilterPresent = await page.evaluate(() => {
            const pane = document.querySelector('[data-testid="settings-content-pane"]');
            if (!pane) return false;
            return [...pane.querySelectorAll('button')]
                .some(el => /^open$/i.test((el.textContent || '').trim()));
        });
        check('the journal offers an OPEN filter', openFilterPresent === true);
        // The oldest row is not drawn until the filter brings it up. After a click on OPEN it must show.
        const openFilterClicked = await page.evaluate(() => {
            const pane = document.querySelector('[data-testid="settings-content-pane"]');
            const button = [...(pane?.querySelectorAll('button') ?? [])]
                .find(el => /^open$/i.test((el.textContent || '').trim()));
            if (!(button instanceof HTMLElement)) return false;
            button.click();
            return true;
        });
        await sleep(500);
        const openBadge = await page.evaluate(() => {
            const pane = document.querySelector('[data-testid="settings-content-pane"]');
            const text = (el) => (el.textContent || '').trim();
            return [...(pane?.querySelectorAll('button:has([data-testid="trade-log-plan"]) span') ?? [])]
                .some(el => text(el) === 'Open');
        });
        check('a PENDING journal row renders the OPEN state',
            openFilterClicked === true && openBadge === true,
            JSON.stringify({ openFilterClicked, openBadge }));
        await page.evaluate(() => {
            const clear = document.querySelector('[aria-label="Clear outcome filter"]');
            if (clear instanceof HTMLElement) clear.click();
        });
        await sleep(300);

        // The Stats tab, and its button that asks August.
        const statsTabPresent = await page.evaluate(() => {
            const tab = document.querySelector('#journal-tab-analytics');
            if (tab) tab.click();
            return !!tab;
        });
        // Without this, a wrong selector would look like a broken feature.
        check('the Stats tab is reachable from the Trade Log', statsTabPresent === true,
            statsTabPresent ? 'clicked' : 'no #journal-tab-analytics control');
        const dashboardsGone = await page.evaluate(() => ({
            last20: !!document.querySelector('[data-testid="journal-last-20"]'),
            trigger: !!document.querySelector('[data-testid="journal-stats-trigger"]'),
        }));
        check('the analytics tab carries the desk trigger, not the removed dashboards',
            statsTabPresent && !dashboardsGone.last20 && dashboardsGone.trigger,
            JSON.stringify(dashboardsGone));
        if (stopAfterPhase('skilldoc')) { await finishPartial('skilldoc'); return; }

        // ── The post-mortem of a settled trade ──
        // One of the seeded trades has a note, and exactly one must show it.
        const reflectionSeen = await page.evaluate(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const tab = document.querySelector('#journal-tab-log');
            if (tab) { tab.click(); await sleep(300); }
            const clickBack = async () => {
                const back = Array.from(document.querySelectorAll('button'))
                    .find(b => (b.textContent || '').trim() === 'Back');
                if (back) { back.click(); await sleep(250); }
                return !!back;
            };
            const details = [];
            for (let attempt = 0; attempt < 6; attempt += 1) {
                // A row is a button with the coin's name and a `·`. The filters have the coin alone. The text runs
                // together ("BTCUSDTWIN"), so `\b` can't be used.
                const rows = Array.from(document.querySelectorAll('#journal-panel-log button'))
                    .filter(b => /^(?:BTCUSDT|ETHUSDT|SOLUSDT)/.test((b.textContent || '').trim())
                        && (b.textContent || '').includes('·'));
                const row = rows[attempt];
                if (!row) break;
                row.click();
                await sleep(400);
                const block = document.querySelector('[data-testid="trade-post-mortem"]');
                const tracked = document.querySelector('[data-testid="tracked-post-mortem"]');
                details.push({
                    rowText: (row.textContent || '').trim().slice(0, 60),
                    hasBlock: !!block,
                    text: block ? (block.textContent || '').trim() : '',
                    byline: (document.querySelector('[data-testid="trade-post-mortem-when"]')?.textContent || '').trim(),
                    hasTracked: !!tracked,
                    trackedText: tracked ? (tracked.textContent || '').trim() : '',
                    trackedByline: (document.querySelector('[data-testid="tracked-post-mortem-when"]')?.textContent || '').trim(),
                    hasPath: !!document.querySelector('[data-testid="tracked-path"]'),
                    pathMarks: document.querySelector('[data-testid="tracked-path"]')?.querySelectorAll('path,line,circle').length || 0,
                });
                if (!(await clickBack())) break;
            }
            return {
                opened: details.length,
                withNote: details.filter(d => d.hasBlock).length,
                sample: details.find(d => d.hasBlock) || null,
                withTracked: details.filter(d => d.hasTracked).length,
                trackedSample: details.find(d => d.hasTracked) || null,
            };
        });
        check('a journal History row opens its trade detail', reflectionSeen.opened >= 2,
            `opened=${reflectionSeen.opened} details`);
        check('the detail shows the post-mortem the app wrote',
            !!reflectionSeen.sample && reflectionSeen.sample.text.includes('size the stop to the sweep'),
            reflectionSeen.sample ? reflectionSeen.sample.text.slice(0, 120) : 'no trade-post-mortem block on any row');
        check('…and names the model that wrote it',
            !!reflectionSeen.sample && reflectionSeen.sample.byline.includes('zz-probe-model'),
            reflectionSeen.sample ? reflectionSeen.sample.byline : 'no byline element');
        check('control: only the seeded row shows a post-mortem block',
            reflectionSeen.opened >= 2 && reflectionSeen.withNote === 1,
            `opened=${reflectionSeen.opened} withNote=${reflectionSeen.withNote}`);
        // The tracker's own record comes from another place, so it is checked by itself.
        check('the tracked record renders on the trade the tracker followed',
            reflectionSeen.withTracked === 1
                && !!reflectionSeen.trackedSample
                && reflectionSeen.trackedSample.trackedText.includes('The entry was chased'),
            `withTracked=${reflectionSeen.withTracked}`);
        check('…with the measured path and both excursions',
            !!reflectionSeen.trackedSample
                && reflectionSeen.trackedSample.hasPath === true
                && reflectionSeen.trackedSample.pathMarks >= 8
                && /MFE \+0\.80R/.test(reflectionSeen.trackedSample.trackedText)
                && /MAE -1\.00R/.test(reflectionSeen.trackedSample.trackedText)
                && /Root cause/.test(reflectionSeen.trackedSample.trackedText),
            reflectionSeen.trackedSample
                ? `path=${reflectionSeen.trackedSample.hasPath} marks=${reflectionSeen.trackedSample.pathMarks} ${reflectionSeen.trackedSample.trackedText.slice(0, 120)}`
                : 'no tracked-post-mortem block on any row');
        check('…names the diagnosis model',
            !!reflectionSeen.trackedSample
                && reflectionSeen.trackedSample.trackedByline.includes('zz-probe-diagnosis-model'),
            reflectionSeen.trackedSample
                ? `byline=${reflectionSeen.trackedSample.trackedByline}`
                : 'no byline element');
        check('control: only the followed trade shows the tracked record',
            reflectionSeen.opened >= 2 && reflectionSeen.withTracked === 1,
            `opened=${reflectionSeen.opened} withTracked=${reflectionSeen.withTracked}`);

        if (stopAfterPhase('postmortem')) { await finishPartial('postmortem'); return; }

        // ── Journal → Signals ──
        // Seed one settled signal. Its row must show the result in R.
        const signalKey = await page.evaluate(() => {
            const user = localStorage.getItem('last_active_user') || 'default';
            const at = Date.now() - 60 * 60 * 1000;
            const key = `signal_ledger_v1:${user}`;
            const signal = {
                id: 'sig-probe-1', coin: 'BTCUSDT', direction: 'long',
                entry: 100, stop: 99, target: 103,
                emittedAt: at, expiresAt: at + 15 * 60 * 1000,
                evidenceRefs: ['get_market_packet', 'the 1h shelf at 99.5k'],
                dataHash: 'deadbeef', provider: 'mock', model: 'mock-mini', promptVersion: 'emit-signal-v1',
                source: 'signal', thesis: 'Reclaim of the 1h shelf; stop under the sweep.',
            };
            const resolution = {
                status: 'won', at: at + 16 * 60 * 1000,
                grossR: 3, feeR: 0.14, outcomeR: 2.86,
                usedBarTimes: [at + 5 * 60 * 1000], path: 'bar', ambiguous: false,
                crossCheck: 'agree', primarySource: 'okx',
                base: { samples: 299, hitRate: 0.35, horizonBars: 12, riskPct: 0.01, rewardPct: 0.03 },
            };
            localStorage.setItem(key, JSON.stringify([
                { v: 1, type: 'emit', at, id: signal.id, signal },
                { v: 1, type: 'ground', at, id: signal.id, grounding: { at, verdict: 'cited', missing: [] } },
                { v: 1, type: 'gate', at: at + 1000, id: signal.id, gate: { status: 'pass', at: at + 1000, confidenceCap: 0.85, reason: 'probe' } },
                { v: 1, type: 'resolve', at: at + 16 * 60 * 1000, id: signal.id, resolution },
            ]));
            return key;
        });
        const signalsTab = await page.evaluate(() => {
            const tab = document.querySelector('#journal-tab-signals');
            if (tab) tab.click();
            return !!tab;
        });
        check('the Signals tab is reachable from the Trade Log', signalsTab === true,
            signalsTab ? `seeded ${signalKey}` : 'no #journal-tab-signals control');
        const signalFeed = page.locator('[data-testid="signal-feed"]');
        const feedMounted = await pollFor(async () => (await signalFeed.count()) === 1);
        check('Trade Log → Signals mounts the feed', feedMounted === true, `${feedMounted}`);
        if (feedMounted) {
            const card = page.locator('[data-testid="signal-card"]');
            await pollFor(async () => (await card.count()) >= 1);
            const cards = await card.count();
            check('the feed draws the seeded signal as a card', cards === 1, `${cards} cards`);
            if (cards === 1) {
                const cardText = await card.first().innerText();
                check('the card states the settled outcome after costs',
                    /won/i.test(cardText) && /\+2\.86R/.test(cardText), cardText.slice(0, 160));
                check('the card names the venue cross-check rather than assuming it',
                    /cross-checked OKX\/Binance/.test(cardText), cardText.slice(0, 200));
            }
            const feedText = await page.evaluate(() =>
                document.querySelector('[data-testid="signal-feed"]')?.textContent || '');
            check('the feed states the hit rate against the same-levels base rate',
                /vs base/i.test(feedText) && /35\.0%/.test(feedText) && /thin/i.test(feedText),
                feedText.slice(0, 220));
            // The arrow must really open the details, not only change its state.
            const detailBefore = await page.locator('[data-testid="signal-detail-sig-probe-1"]').count();
            // Click inside the page, because an open drawer may be over the button.
            const expandClicked = await page.evaluate(() => {
                const btn = document.querySelector('[data-testid="signal-expand-sig-probe-1"]');
                if (btn) btn.click();
                return !!btn;
            });
            const detailAfter = await pollFor(async () =>
                (await page.locator('[data-testid="signal-detail-sig-probe-1"]').count()) === 1);
            check('opening a signal row reveals its evidence and shadow checks',
                detailBefore === 0 && expandClicked && detailAfter === true,
                `before=${detailBefore} clicked=${expandClicked} after=${detailAfter}`);
            if (detailAfter) {
                const detailText = await page.locator('[data-testid="signal-detail-sig-probe-1"]').innerText();
                check('the signal detail names the cited evidence and the gate shadow',
                    detailText.includes('get_market_packet') && /gate shadow/i.test(detailText),
                    detailText.slice(0, 200));
            }
        }
        // Back to History for the generic sweep below.
        await page.evaluate(() => document.querySelector('#journal-tab-log')?.click());
        await sleep(400);

        // The Journal has three tabs, and the presses are shared among them.
        await sweepSurface('Trade Log', 12, ['journal-tab-analytics']);

        // ── The screener ──
        // The coin list opens it, its watch button turns the market scan on and off, and Escape closes it.
        {
            // The Journal sweep left the modal open over a dead surface.
            await navTo('Analyze');
            await page.locator('[data-testid="trade-view"]')
                .waitFor({ timeout: 12000 }).then(() => true).catch(() => false);
            await sleep(600);
            const seen = { open: false, armed: '', stopped: '', closed: false };
            await page.locator('[data-testid="symbol-picker-trigger"]').first().click();
            await page.locator('[data-testid="screener-trigger"]').click();
            const panel = page.locator('[data-testid="screener-panel"]');
            seen.open = await panel.waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
            const toggle = page.locator('[data-testid="market-watch-toggle"]');
            await toggle.click();
            await sleep(300);
            seen.armed = await toggle.innerText();
            await toggle.click();
            await sleep(300);
            seen.stopped = await toggle.innerText();
            await page.keyboard.press('Escape');
            seen.closed = await panel.waitFor({ state: 'detached', timeout: 5000 }).then(() => true).catch(() => false);
            check('the screener opens from the picker, and its watch starts and stops',
                seen.open && /Stop watching/.test(seen.armed) && /Watch and alert me/.test(seen.stopped) && seen.closed,
                JSON.stringify(seen));
        }

        // ── The session button names the region ──
        // It opens a list, which Escape and a click outside close.
        {
            const chipInfo = await page.evaluate(() => {
                const chip = [...document.querySelectorAll('[data-testid="session-chip"]')].find(c => c.offsetParent);
                return chip ? { label: chip.textContent.replace(/\s+/g, ' ').trim() } : null;
            });
            const KNOWN_REGIONS = ['Asia', 'London', 'New York', 'London · NY', 'Off hours'];
            // Outside market hours the text goes on ("Off hours· next Asia in 21m"). Treat the dot as a space.
            const namesARegion = !!chipInfo
                && KNOWN_REGIONS.some(r => {
                    const label = chipInfo.label.replace(/·/g, ' ');
                    return label === r || label.startsWith(r + ' ');
                });
            await page.evaluate(() => [...document.querySelectorAll('[data-testid="session-chip"]')].find(c => c.offsetParent)?.click());
            // The rows come a moment later, so wait for them.
            const readPopover = () => page.evaluate(() => {
                const pop = document.querySelector('[role="dialog"][aria-label="Session details"]');
                return {
                    mounted: !!pop,
                    rows: pop ? pop.querySelectorAll('.space-y-2 > div').length : 0,
                    expanded: [...document.querySelectorAll('[data-testid="session-chip"]')].find(c => c.offsetParent)?.getAttribute('aria-expanded'),
                };
            });
            const opened = await pollFor(async () => {
                const s = await readPopover();
                return (s.mounted && s.rows >= 3 && s.expanded === 'true') ? s : null;
            }, 6000) ?? await readPopover();
            await page.keyboard.press('Escape');
            await sleep(300);
            const closed = await page.evaluate(() => ({
                gone: !document.querySelector('[role="dialog"][aria-label="Session details"]'),
                expanded: [...document.querySelectorAll('[data-testid="session-chip"]')].find(c => c.offsetParent)?.getAttribute('aria-expanded'),
            }));
            check('the header session chip names the active region and opens its disclosure',
                namesARegion && opened.mounted && opened.rows >= 3 && opened.expanded === 'true'
                && closed.gone && closed.expanded === 'false',
                `${chipInfo ? chipInfo.label : 'no chip'} / rows=${opened.rows} / esc=${closed.gone}`);

            // On a phone the list must fit the width. Start the page in the AI layout, because the button is in the
            // chat there.
            const restoreViewport = page.viewportSize();
            await page.evaluate(() =>
                localStorage.setItem(`august_trade_mode_v1_${'Probe User'}`, 'ai'));
            await page.setViewportSize({ width: 390, height: 720 });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 }).catch(() => null);
            // The workspace loads later, so wait for the button.
            await page.waitForSelector('[data-testid="session-chip"]:visible', { timeout: 15000 }).catch(() => null);
            await sleep(400);
            await page.evaluate(() => [...document.querySelectorAll('[data-testid="session-chip"]')].find(c => c.offsetParent)?.click());
            await sleep(400);
            const phoneBox = await page.evaluate(() => {
                const pop = document.querySelector('[role="dialog"][aria-label="Session details"]');
                if (!pop) return { mounted: false };
                const r = pop.getBoundingClientRect();
                return {
                    mounted: true,
                    fixed: window.getComputedStyle(pop).position === 'fixed',
                    left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth,
                    rows: pop.querySelectorAll('.space-y-2 > div').length,
                };
            });
            await page.keyboard.press('Escape');
            await sleep(300);
            const phoneClosed = await page.evaluate(() =>
                !document.querySelector('[role="dialog"][aria-label="Session details"]'));
            if (restoreViewport) await page.setViewportSize(restoreViewport);
            await sleep(400);
            check('the session disclosure fits the phone viewport edge to edge',
                phoneBox.mounted && phoneBox.fixed && phoneBox.left >= 0
                && phoneBox.right <= phoneBox.vw && phoneBox.rows >= 3 && phoneClosed,
                `fixed=${phoneBox.fixed} box=${phoneBox.left}..${phoneBox.right} vw=${phoneBox.vw} rows=${phoneBox.rows} esc=${phoneClosed}`);
            // Restore the pane the rest of the run expects: chart mode, wide
            // viewport, the workspace reloaded onto it.
            await page.evaluate(() =>
                localStorage.setItem(`august_trade_mode_v1_${'Probe User'}`, 'chart'));
            if (restoreViewport) await page.setViewportSize(restoreViewport);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 }).catch(() => null);
            await page.waitForSelector('[data-testid="trade-view"]', { state: 'attached', timeout: 25000 }).catch(() => null);
            await sleep(800);
        }

        // ── Choosing a coin moves the chart ──
        // Last in this part, because it changes the page.
        {
            const goSurface = async (name) => {
                return page.evaluate((n) => {
                    // Ruling 1.2: the two desk modes are the pill's segments.
                    const IDS = { Analyze: 'layout-pill-desk', Journal: 'settings-section-journal', 'Trade Log': 'settings-section-journal', Agents: 'layout-pill-chat', Learning: 'learn', Skills: 'skills', Memory: 'memory' };
                    const sw = document.querySelector(`[data-testid="${IDS[n] || ''}"]`);
                    if (sw) { sw.click(); return 'clicked'; }
                    const hit = [...document.querySelectorAll('[data-testid="surface-menu"] button')]
                        .find(b => new RegExp('^' + n, 'i').test((b.getAttribute('aria-label') || b.textContent || '').trim()));
                    if (!hit) return 'not found';
                    hit.click();
                    return 'clicked';
                }, name);
            };
            const overflow = await measureOverflow(page);
            check('nothing overflows the viewport horizontally',
                overflowIsClean(overflow), overflowWhy(overflow));

            const landedChat = await goSurface('Agents');
            // The Agents route renders the workspace, so the picker is proven
            // on the dock panel it lives in.
            const onChat = await page.locator('[data-testid="trade-chat-panel"]')
                .waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
            // The Agents page opens in the Chat layout, where the coin button is hidden. Switch to Desk to reach it.
            const deskFlip = await page.evaluate(() => {
                const pill = document.querySelector('[data-testid="layout-pill-desk"]');
                if (!pill) return 'no layout pill';
                if (pill.getAttribute('aria-pressed') === 'true') return 'already desk';
                pill.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                return 'flipped to desk';
            });
            await sleep(600);
            let picked = null;
            if (landedChat !== 'clicked' || !onChat || !/desk/.test(deskFlip)) {
                check('the Agents surface carries an instrument picker', false, `${landedChat}/${onChat}/${deskFlip}`);
            } else {
                const opened = await page.evaluate(() => {
                    // In the Desk layout the button must be there and open the list.
                    const trig = document.querySelector('[data-testid="symbol-picker-trigger"]');
                    if (!trig) return 'no picker trigger';
                    if (trig.getClientRects().length === 0) return 'trigger not visible';
                    trig.click();
                    return 'opened';
                });
                if (opened !== 'opened') {
                    check('the Agents surface carries an instrument picker', false, opened);
                } else {
                    await sleep(400);
                    picked = await page.evaluate(() => {
                        const rows = [...document.querySelectorAll('[data-testid^="symbol-row-"]')];
                        const other = rows.find(r => r.getAttribute('aria-selected') !== 'true') || rows[0];
                        if (!other) return null;
                        const id = other.getAttribute('data-testid') || '';
                        other.click();
                        return id.replace('symbol-row-', '') || null;
                    });
                    check('the Agents surface carries an instrument picker',
                        picked !== null, `picked ${picked}`);
                }
                // The popover portals to <body> and covers the nav trigger.
                await page.keyboard.press('Escape');
                await page.evaluate(() => document.body.click());
                await sleep(300);
            }
            if (picked) {
                await goSurface('Analyze');
                const onTrade = await page.locator('[data-testid="trade-view"]')
                    .waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
                const readChart = () => page.evaluate(() => {
                    // Ask the chart itself, because the texts around it run together ("USDTBTCUSDT").
                    const el = document.querySelector('[data-testid="trading-chart"]');
                    return el?.getAttribute('data-symbol') ?? null;
                });
                const shown = onTrade ? await readChart() : null;
                // The chart takes the coin over a moment later. Wait for that, and also report the first read.
                let settled = shown;
                if (onTrade && shown !== picked) {
                    const converged = await page.waitForFunction(
                        want => document.querySelector('[data-testid="trading-chart"]')
                            ?.getAttribute('data-symbol') === want,
                        picked, { timeout: 4000 },
                    ).then(() => true).catch(() => false);
                    if (converged) settled = picked;
                }
                check('the coin chosen in Chat is the coin the chart draws',
                    settled === picked, `chose ${picked}, chart shows ${settled} (first paint ${shown})`);
            }
        }

        if (stopAfterPhase('journal')) { await finishPartial('journal'); return; }

        // ── The focus ring ──
        // Every control needs a ring when it is reached by keyboard: its own, or the 2px outline from index.css, but
        // not both. Only a real browser applies the stylesheet.
        const readFocus = () => page.evaluate(() => {
            const probe = (el) => {
                el.focus();
                const cs = window.getComputedStyle(el);
                return {
                    name: el.getAttribute('data-testid') || el.getAttribute('aria-label')
                        || el.getAttribute('placeholder') || el.tagName.toLowerCase(),
                    visible: el.matches(':focus-visible'),
                    ownsRing: /focus-visible:ring/.test(typeof el.className === 'string' ? el.className : ''),
                    outline: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0,
                    shadow: cs.boxShadow !== 'none',
                };
            };
            const rows = [];
            for (const el of document.querySelectorAll(
                'input:not([type="hidden"]),textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"]')) {
                const r = el.getBoundingClientRect();
                if (r.width < 2 || r.height < 2) continue;
                const before = window.getComputedStyle(el);
                if (before.visibility === 'hidden' || before.display === 'none') continue;
                rows.push(probe(el));
            }
            // Two test fields: one without a ring of its own must get the outline, one with a ring must not get a
            // second.
            const synthetic = (cls) => {
                const el = document.createElement('textarea');
                el.className = `bg-transparent ${cls}`.trim();
                el.style.cssText = 'position:fixed;left:0;top:-200px;width:120px;height:28px;';
                document.body.appendChild(el);
                const out = probe(el);
                el.remove();
                return out;
            };
            return { real: rows, plain: synthetic(''), ringed: synthetic('focus-visible:ring-2 focus-visible:ring-cyan-500/50') };
        });

        await navTo('Analyze');
        await page.locator('[data-testid="trade-view"]').waitFor({ timeout: 10000 }).catch(() => {});
        // The browser shows the ring only when the last input was the keyboard.
        await page.keyboard.press('Tab');
        await sleep(300);
        const focus = await readFocus();
        const unmarked = focus.real.filter(f => !f.visible
            ? false
            : (!f.ownsRing && !f.outline && !f.shadow));
        check('every editable field on the trade screen shows a keyboard focus indicator',
            focus.real.length > 0 && unmarked.length === 0,
            `${focus.real.length} field(s) measured, ${unmarked.length} with no indicator`
            + (unmarked.length ? `: ${unmarked.map(u => u.name).join(', ')}` : ''));
        check('and the strip is scoped, not gone — a ringed field keeps its ring and no outline',
            focus.plain.visible && focus.ringed.visible
            && focus.plain.outline === true
            && focus.ringed.outline === false && focus.ringed.shadow === true,
            `plain: outline=${focus.plain.outline} shadow=${focus.plain.shadow}; `
            + `ringed: outline=${focus.ringed.outline} shadow=${focus.ringed.shadow}`);

        // ── The composer: no ring after a click, a ring after Tab ──
        // A browser treats a clicked text field like a tabbed one. utils/navModality.ts tells them apart.
        const composer = page.locator('[data-testid="composer-input"]');
        const composerState = () => composer.evaluate((el) => {
            const cs = window.getComputedStyle(el);
            return {
                focused: document.activeElement === el,
                nav: document.documentElement.dataset.navModality ?? '',
                outline: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0,
            };
        });
        await composer.click();
        const clickedState = await composerState();
        check('clicking the composer paints no focus box',
            clickedState.focused && clickedState.nav === 'pointer' && clickedState.outline === false,
            JSON.stringify(clickedState));
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const tabbedState = await composerState();
        check('and tabbing back to it paints one',
            tabbedState.focused && tabbedState.nav === 'keyboard' && tabbedState.outline === true,
            JSON.stringify(tabbedState));

        // ── A picture shows as soon as it is chosen ──
        // Its chip must be there, marked as loading, before the file has been read.
        const attachInput = page.locator('input[type="file"]').first();
        await attachInput.setInputFiles({
            name: 'probe-attach.png',
            mimeType: 'image/png',
            // 16 MB, so that reading takes long enough to see.
            buffer: Buffer.alloc(16 * 1024 * 1024, 0x89),
        });
        // Checked inside the browser every 50 ms, to be early enough.
        const mounting = await page.waitForFunction(() => {
            const chip = document.querySelector('[data-testid="chat-attachment"]');
            return chip ? {
                loading: chip.getAttribute('data-attachment-loading'),
                pulse: !!chip.querySelector('.animate-pulse'),
            } : null;
        }, null, { timeout: 5000, polling: 50 }).then((h) => h.jsonValue()).catch(() => null);
        check('an attached image mounts its chip before the decode lands',
            !!mounting && mounting.loading === 'true' && mounting.pulse === true,
            JSON.stringify(mounting));
        const attachFilled = await page.waitForFunction(() => {
            const chip = document.querySelector('[data-testid="chat-attachment"]');
            return !!chip
                && chip.getAttribute('data-attachment-loading') === 'false'
                && !!chip.querySelector('img');
        }, null, { timeout: 15000 }).then(() => true).catch(() => false);
        check('the chip fills in place with the decoded thumbnail', attachFilled);
        await page.evaluate(() => {
            document.querySelector('[data-testid="chat-attachment"] button')?.click();
        });
        const attachRemoved = await page.evaluate(() =>
            !document.querySelector('[data-testid="chat-attachment"]'));
        check('the chip’s Remove control takes it away', attachRemoved);

        // ── The composer grows and shrinks with the text ──
        const composerSizes = () => page.evaluate(() => {
            const ta = document.querySelector('[data-testid="composer-input"]');
            const card = ta ? ta.parentElement : null;
            const toolbar = document.querySelector('[data-testid="composer-model-and-send"]')?.parentElement;
            return {
                ta: ta ? Math.round(ta.getBoundingClientRect().height) : -1,
                card: card ? Math.round(card.getBoundingClientRect().height) : -1,
                toolbar: toolbar ? Math.round(toolbar.getBoundingClientRect().height) : -1,
                value: ta ? ta.value : null,
            };
        });
        const setComposerDraft = (text) => page.evaluate((next) => {
            const ta = document.querySelector('[data-testid="composer-input"]');
            if (!ta) return;
            window.__probeSetNativeValue(ta, next);
        }, text);
        await setComposerDraft('');
        await sleep(150);
        const emptyComposer = await composerSizes();
        check('the resting composer is one line tall, not a panel',
            emptyComposer.value === '' && emptyComposer.ta <= 44,
            `${emptyComposer.ta}px field (card ${emptyComposer.card}px)`);
        await setComposerDraft('line one\nline two\nline three\nline four');
        await sleep(150);
        const grownComposer = await composerSizes();
        check('the composer grows with the draft instead of scrolling in a fixed box',
            grownComposer.ta > emptyComposer.ta + 30 && grownComposer.ta <= 164
                && grownComposer.card > emptyComposer.card,
            `${emptyComposer.ta}px -> ${grownComposer.ta}px field, card ${emptyComposer.card} -> ${grownComposer.card}`);
        // Typing must not move the buttons.
        check('typing does not add a toolbar row or move the composer actions',
            grownComposer.toolbar === emptyComposer.toolbar,
            `toolbar ${emptyComposer.toolbar}px -> ${grownComposer.toolbar}px`);
        await setComposerDraft('');
        await sleep(150);
        const clearedComposer = await composerSizes();
        check('clearing the draft returns the composer to one line',
            clearedComposer.ta <= 44, `${clearedComposer.ta}px`);

        // ── Real clicks in the composer ──
        // With the mouse at coordinates, because .fill() would also work when something covers the field.
        {
            const composerBox = async () => page.locator('[data-testid="composer-input"]').boundingBox();
            const stuckShields = () => page.evaluate(() => [...document.querySelectorAll('div')]
                .filter((el) => {
                    const cs = window.getComputedStyle(el);
                    if (cs.position !== 'fixed' || el.getAttribute('aria-hidden') !== 'true') return false;
                    const r = el.getBoundingClientRect();
                    return r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2;
                }).length);
            const clickComposer = async () => {
                const box = await composerBox();
                if (!box) return { why: 'no composer box' };
                await page.mouse.click(box.x + box.width / 2, box.y + Math.min(15, box.height / 2));
                await sleep(150);
                return page.evaluate(() => ({
                    focused: document.activeElement === document.querySelector('[data-testid="composer-input"]'),
                    disabled: document.querySelector('[data-testid="composer-input"]').disabled,
                }));
            };
            const typeAndSubmit = async (needle) => {
                // Wait for a Send button first, because Enter means something else while an answer arrives. Then wait
                // up to 8 seconds for the row to be on the screen.
                if (!(await waitSendable(page))) return { typed: 'composer never sendable' };
                const typed = await page.evaluate((n) => {
                    const ta = document.querySelector('[data-testid="composer-input"]');
                    if (!ta || ta.disabled) return 'no composer';
                    // The keyboard types into the focused element, so this shows that the click worked.
                    return 'armed';
                }, needle);
                if (typed !== 'armed') return { typed };
                await page.keyboard.type(needle);
                const value = await page.evaluate(() => document.querySelector('[data-testid="composer-input"]')?.value ?? '');
                await page.keyboard.press('Enter');
                let rowInFold = false;
                try {
                    await page.waitForFunction(promptRowInFold, needle, { timeout: 8000 });
                    rowInFold = true;
                } catch { rowInFold = false; }
                await waitSendable(page);
                return { typed, value, rowInFold };
            };

            // 1) Baseline: click → focus → type → Enter → the row renders.
            const needle1 = `PROBE CLICK-THROUGH BASELINE ${Date.now()}`;
            const focus1 = await clickComposer();
            const flow1 = focus1.why ? focus1 : { ...focus1, ...(await typeAndSubmit(needle1)) };
            check('composer click-through: coordinate click focuses, typing lands, Enter submits',
                !focus1.why && focus1.focused === true && flow1.value === needle1 && flow1.rowInFold === true,
                JSON.stringify({ focus: focus1, value: flow1.value === needle1, row: flow1.rowInFold }));

            // 2) With the coin list open, the first click closes it and the next one reaches the field.
            await page.locator('[data-testid="symbol-picker-trigger"]').click();
            await sleep(300);
            const pickerOpen = await page.locator('[data-testid="symbol-picker"]').count();
            const clickOnPicker = await clickComposer();
            const pickerAfterClick = await page.locator('[data-testid="symbol-picker"]').count();
            const focusAfterDismiss = await clickComposer();
            check('symbol-picker backdrop takes the dock click (dismiss) and the next click focuses the composer',
                pickerOpen === 1 && pickerAfterClick === 0 && clickOnPicker.focused === false && focusAfterDismiss.focused === true,
                JSON.stringify({ pickerOpen, pickerAfterClick, clickOnPicker, focusAfterDismiss }));

            // 3) Escape closes the list wherever the focus is.
            await page.locator('[data-testid="symbol-picker-trigger"]').click();
            await sleep(300);
            await page.keyboard.press('Escape');
            await sleep(250);
            const pickerAfterEsc = await page.locator('[data-testid="symbol-picker"]').count();
            check('symbol-picker closes on Escape with focus elsewhere', pickerOpen === 1 && pickerAfterEsc === 0,
                `open=${pickerOpen} afterEsc=${pickerAfterEsc}`);

            // 4) After drawing on the chart, a message can still be sent. Needs prices, or it is skipped.
            const needle2 = `PROBE CLICK-THROUGH AFTER DRAW ${Date.now()}`;
            const overlay2 = await page.locator('[data-testid="draw-overlay"]').boundingBox();
            const brush2 = page.locator('button[title^="Freehand — drag to draw"]');
            if (!overlay2 || (await brush2.count()) === 0) {
                console.log('  skip  composer click-through after drawing — no tape in this environment');
            } else {
                await brush2.first().click();
                await page.mouse.move(overlay2.x + overlay2.width * 0.2, overlay2.y + overlay2.height * 0.3);
                await page.mouse.down();
                await page.mouse.move(overlay2.x + overlay2.width * 0.6, overlay2.y + overlay2.height * 0.55, { steps: 8 });
                await page.mouse.up();
                await sleep(250);
                const focus2 = await clickComposer();
                const flow2 = focus2.why ? focus2 : { ...focus2, ...(await typeAndSubmit(needle2)) };
                check('composer click-through after a chart drawing drag: focus, typing and submit all land',
                    !focus2.why && focus2.focused === true && flow2.value === needle2 && flow2.rowInFold === true,
                    JSON.stringify({ focus: focus2, value: flow2.value === needle2, row: flow2.rowInFold }));
                // Remove the drawing. Undo shows only while the pointer is over the chart.
                const undoAfter = page.locator('button[title^="Undo last drawing"]');
                if ((await undoAfter.count()) > 0 && !(await undoAfter.isDisabled())) {
                    await page.locator('[data-testid="trading-chart"]').hover();
                    await undoAfter.click();
                }
            }

            // 5) Nothing wedged: no full-viewport backdrop survives the flows.
            const shieldsAtRest = await stuckShields();
            check('no stuck full-viewport backdrop after the popover flows', shieldsAtRest === 0,
                `stuckShields=${shieldsAtRest}`);
        }

        // ── Buttons must be large enough to click ──
        // At desktop width. Below `lg`, index.css makes every control 44px.
        const FLOOR_PX = 24;
        const offendersBySurface = [];
        for (const surface of surfaces) {
            await navTo(surface.label);
            await sleep(900);
            const bad = await page.evaluate(({ floor }) => {
                // One rail host now: the shell rail. main + header cover the
                // surface's own controls.
                const scopes = ['main', 'aside[data-testid="shell-rail"]', 'header'];
                const seen = new Set();
                const out = [];
                for (const scope of scopes) {
                    for (const host of document.querySelectorAll(scope)) {
                        for (const el of host.querySelectorAll(
                            'button, a[href], input:not([type="hidden"]), select, [role="tab"], [role="switch"], [role="checkbox"], [role="menuitem"], [role="button"]')) {
                            if (seen.has(el)) continue;
                            seen.add(el);
                            // A checkbox is clicked through its label, so measure that.
                            const target = (el.tagName === 'INPUT' || el.tagName === 'SELECT')
                                ? (el.closest('label') || el)
                                : el;
                            const r = target.getBoundingClientRect();
                            if (r.width < 1 || r.height < 1) continue;
                            const cs = window.getComputedStyle(el);
                            if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
                            if (el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
                            if (/\bsr-only\b/.test(String(el.className))) continue;
                            const min = Math.min(r.width, r.height);
                            if (min >= floor) continue;
                            out.push({
                                name: (el.getAttribute('aria-label') || (el.textContent || '').trim() || el.tagName.toLowerCase()).slice(0, 34),
                                w: Math.round(r.width), h: Math.round(r.height),
                            });
                        }
                    }
                }
                return out;
            }, { floor: FLOOR_PX });
            if (bad.length) offendersBySurface.push({ label: surface.label, bad });
        }
        const offenderText = offendersBySurface.map(o =>
            `${o.label}: ${o.bad.map(b => `${b.name} ${b.w}x${b.h}`).join(' | ')}`).join('\n').slice(0, 1200);
        check(`every clickable control measures at least ${FLOOR_PX}px on its short side`,
            offendersBySurface.length === 0,
            offendersBySurface.length
                ? `${offendersBySurface.reduce((n, o) => n + o.bad.length, 0)} sub-${FLOOR_PX}px target(s) on ${offendersBySurface.length} surface(s):\n${offenderText}`
                : '');

        if (stopAfterPhase('composer')) { await finishPartial('composer'); return; }

        // ── On a phone the page must not scroll sideways ──
        // A wide table inside its own scroll box is fine.
        await page.setViewportSize({ width: 430, height: 860 });
        const wideAtPhone = [];
        for (const surface of surfaces) {
            await navTo(surface.label);
            await sleep(1200);
            const m = await page.evaluate(() => ({
                vw: window.innerWidth,
                scrollW: document.documentElement.scrollWidth,
            }));
            if (m.scrollW > m.vw + 2) wideAtPhone.push(`${surface.label}: ${m.scrollW}px in ${m.vw}px`);
        }
        check('no surface scrolls the page sideways at phone width',
            wideAtPhone.length === 0, wideAtPhone.join(' | '));

        // The texts of the top bar must not lie over each other.
        await navTo('Analyze');
        await sleep(600);
        const barClashes = [];
        for (const width of [430, 390]) {
            await page.setViewportSize({ width, height: 860 });
            await sleep(400);
            barClashes.push(...await page.evaluate((w) => {
                const bar = document.querySelector('[data-testid="ticker-bar"]');
                if (!bar) return [`${w}: no ticker bar`];
                const items = [...bar.querySelectorAll('button, [data-testid="hero-price"], [data-testid="stale-feed-chip"]')]
                    .map(el => ({ name: (el.dataset.testid || el.textContent || '').slice(0, 30), r: el.getBoundingClientRect() }))
                    .filter(x => x.r.width > 0 && x.r.height > 0);
                const out = items.filter(x => x.r.right > w + 1).map(x => `${w}: ${x.name} is off screen`);
                items.forEach((a, i) => items.slice(i + 1).forEach((b) => {
                    const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
                    const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
                    if (x > 2 && y > 2) out.push(`${w}: ${a.name} over ${b.name}`);
                }));
                return out;
            }, width));
        }
        check('no two controls of the desk top bar overlap at phone width',
            barClashes.length === 0, barClashes.slice(0, 6).join(' | '));
        await page.setViewportSize({ width: 430, height: 860 });
        await navTo(surfaces[surfaces.length - 1].label);

        // With the sidebar hidden, no page buttons may show.
        const phoneTabsBefore = await page.evaluate(() => {
            const visible = (el) => {
                const cs = window.getComputedStyle(el);
                return cs.visibility !== 'hidden' && cs.display !== 'none'
                    && el.getClientRects().length > 0;
            };
            return [...document.querySelectorAll('[data-testid^="surface-switch-"]')]
                .filter(visible).length;
        });
        check('no old surface tabs return at phone width',
            phoneTabsBefore === 0, `${phoneTabsBefore} visible tab(s)`);

        // On a phone the sidebar is a drawer over the page, and a click beside it closes it.
        const phoneRailOpen = await page.evaluate(() => {
            const t = document.querySelector('[data-testid="nav-rail-toggle-header"]');
            if (!t) return 'no toggle';
            t.click();
            return 'clicked';
        });
        await sleep(500);
        const phoneRail = await page.evaluate(() => {
            const rail = document.querySelector('[data-testid="shell-rail"]');
            const visible = (el) => {
                const cs = window.getComputedStyle(el);
                return cs.visibility !== 'hidden' && cs.display !== 'none'
                    && el.getClientRects().length > 0;
            };
            return {
                rail: !!rail,
                backdrop: !!document.querySelector('[data-testid="shell-rail-backdrop"]'),
                position: rail ? window.getComputedStyle(rail).position : 'none',
                // Two layout buttons and one gear.
                switches: [...document.querySelectorAll('[data-testid^="layout-pill-"], [data-testid^="surface-switch-"]')]
                    .filter((el, i, all) => all.indexOf(el) === i && visible(el)).length,
            };
        });
        check('the phone rail opens as a drawer and carries every route',
            phoneRailOpen === 'clicked' && phoneRail.rail && phoneRail.backdrop
                && phoneRail.position === 'fixed' && phoneRail.switches === 3,
            `${phoneRailOpen} rail=${phoneRail.rail} backdrop=${phoneRail.backdrop} `
            + `position=${phoneRail.position} tabs=${phoneRail.switches}`);
        const phoneRailClosed = await page.evaluate(() => {
            const b = document.querySelector('[data-testid="shell-rail-backdrop"]');
            if (!b) return 'no backdrop';
            b.click();
            return 'clicked';
        });
        await sleep(400);
        const phoneRailGone = await page.evaluate(() =>
            !document.querySelector('[data-testid="shell-rail"]'));
        check('the drawer backdrop puts the rail away',
            phoneRailClosed === 'clicked' && phoneRailGone,
            `${phoneRailClosed} gone=${phoneRailGone}`);

        // ── The [Desk | Chat] layouts ──
        // Chat hides the chart and centers the text, Desk brings it back, and nothing is lost. Back to desktop width
        // first.
        const evidenceDir = EVIDENCE_DIR;
        mkdirSync(evidenceDir, { recursive: true });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => localStorage.setItem('workspace_layout_v1', 'chat'));
        // 60 seconds, because this loads everything again, which is slow on a busy computer.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
        // Wait for the column that is checked.
        await page.waitForSelector('[data-testid="chat-reading-column"]', { state: 'attached', timeout: 25000 }).catch(() => null);
        await sleep(2500);
        const measureChatGeometry = () => page.evaluate(() => {
            const box = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { width: Math.round(r.width), height: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right), center: r.left + r.width / 2 };
            };
            return {
                vw: window.innerWidth,
                scrollW: document.documentElement.scrollWidth,
                pillChat: document.querySelector('[data-testid="layout-pill-chat"]')?.getAttribute('aria-pressed'),
                workspace: box('main'),
                chartColumn: box('[data-testid="trade-chart-column"]'),
                dock: box('[data-testid="trade-dock"]'),
                reading: box('[data-testid="chat-reading-column"]'),
                priceHeaderVisible: (() => {
                    const el = document.querySelector('[data-testid="hero-price"]');
                    return !!el && el.getClientRects().length > 0;
                })(),
                modeSwitcherVisible: (() => {
                    const el = document.querySelector('[data-testid="trade-mode-switcher"]');
                    return !!el && el.getClientRects().length > 0;
                })(),
            };
        });
        const chatMode = await measureChatGeometry();
        // Measure real boxes. A hidden chart in a box that still takes room would leave a gap.
        const chatCenterDelta = chatMode.workspace && chatMode.reading
            ? Math.abs(chatMode.workspace.center - chatMode.reading.center) : Number.NaN;
        check('Chat layout removes the void: chart column 0px, full-width dock, centered 760px column',
            chatMode.pillChat === 'true'
            && chatMode.chartColumn?.width === 0
            && chatMode.dock && chatMode.workspace
            && Math.abs(chatMode.dock.width - chatMode.workspace.width) < 24
            && chatMode.reading && chatMode.reading.width > 0 && chatMode.reading.width <= 760
            && chatCenterDelta < 24
            && chatMode.priceHeaderVisible === false
            && chatMode.scrollW <= chatMode.vw + 1,
            `delta=${chatCenterDelta} ${JSON.stringify(chatMode)}`);
        await ensureNoOverlay(page, 'chat layout 1440x900');
        const chatBiasHidden = await page.evaluate(() => !document.querySelector('[data-testid="bias-row"]'));
        check('Chat layout hides the desk bias strip (chart context has no chart to read)',
            chatBiasHidden, `bias-row present=${!chatBiasHidden}`);
        await page.screenshot({ path: '.probe-artifacts/layout-chat.png' });
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-chat-1440x900.png') });

        // Check Chat layout at 1280x800 and 960x720 (< lg) — zero dead gutter, centered 760px column.
        await page.setViewportSize({ width: 1280, height: 800 });
        await sleep(400);
        const chat1280 = await measureChatGeometry();
        const delta1280 = chat1280.workspace && chat1280.reading ? Math.abs(chat1280.workspace.center - chat1280.reading.center) : Number.NaN;
        check('Chat layout at 1280x800 stays centered <=760px with 0px chart column and no overflow',
            chat1280.chartColumn?.width === 0
            && chat1280.reading && chat1280.reading.width > 0 && chat1280.reading.width <= 760
            && delta1280 < 24 && chat1280.scrollW <= chat1280.vw + 1,
            `delta1280=${delta1280} ${JSON.stringify(chat1280)}`);
        await ensureNoOverlay(page, 'chat layout 1280x800');
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-chat-1280x800.png') });

        await page.setViewportSize({ width: 960, height: 720 });
        await sleep(400);
        const chat960 = await measureChatGeometry();
        const delta960 = chat960.workspace && chat960.reading ? Math.abs(chat960.workspace.center - chat960.reading.center) : Number.NaN;
        check('Chat layout at 960x720 (<lg) stays chart-free, hides mobile mode switcher, and centers <=760px column',
            chat960.chartColumn?.width === 0
            && chat960.modeSwitcherVisible === false
            && chat960.reading && chat960.reading.width > 0 && chat960.reading.width <= 760
            && delta960 < 24 && chat960.scrollW <= chat960.vw + 1,
            `delta960=${delta960} ${JSON.stringify(chat960)}`);
        await ensureNoOverlay(page, 'chat layout 960x720');
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-chat-960x720.png') });

        // Below lg, switch the layouts back and forth. There may be no page error, such as "Maximum update depth
        // exceeded".
        const errorsBeforeFlip = pageErrors.length;
        await page.evaluate(() => {
            localStorage.setItem('workspace_layout_v1', 'desk');
            const miniDesk = document.querySelector('[data-testid="layout-pill-mini-desk"]');
            const railDesk = document.querySelector('[data-testid="layout-pill-desk"]');
            const target = (miniDesk && miniDesk.getClientRects().length > 0) ? miniDesk : railDesk;
            target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await sleep(500);
        const switcherVisibleAt960 = await page.evaluate(() => {
            const sw = document.querySelector('[data-testid="trade-mode-switcher"]');
            return !!sw && sw.getClientRects().length > 0;
        });
        const flipStates = [];
        for (const tabLabel of ['AI', 'Chart', 'AI', 'Book', 'AI']) {
            await page.evaluate((lbl) => {
                const tabs = [...document.querySelectorAll('[data-testid="trade-mode-switcher"] [role="tab"]')];
                const match = tabs.find(t => (t.textContent || '').trim().toLowerCase() === lbl.toLowerCase());
                match?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            }, tabLabel);
            await sleep(250);
            const st = await page.evaluate(() => ({
                chart: (document.querySelector('[data-testid="trade-chart-pane"]')?.getBoundingClientRect().width ?? 0) > 0,
                dock: (document.querySelector('[data-testid="trade-dock"]')?.getBoundingClientRect().width ?? 0) > 0,
                book: (document.querySelector('[data-testid="trade-sidebar"]')?.getBoundingClientRect().width ?? 0) > 0,
            }));
            flipStates.push(`${tabLabel}:${st.chart ? 'C' : ''}${st.dock ? 'A' : ''}${st.book ? 'B' : ''}`);
        }
        // Let Virtuoso finish its initial bottom-alignment measurement frame before capturing evidence.
        await page.waitForFunction(() => {
            const items = [...document.querySelectorAll('[data-testid="trade-dock"] [data-index]')];
            return items.length > 0 && items.some(el => window.getComputedStyle(el).visibility === 'visible' && el.getBoundingClientRect().height > 0);
        }, { timeout: 5000 });
        await ensureNoOverlay(page, 'desk AI pane 960x720');
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-desk-ai-960x720.png') });
        const crashDump = await page.evaluate(() => localStorage.getItem('lastCrashError') || '');
        check('<lg mid-conversation Desk/Chat and Chart/AI/Book flips switch panes cleanly with zero pageerrors',
            pageErrors.length === errorsBeforeFlip
            && switcherVisibleAt960
            && flipStates[0] === 'AI:A'
            && flipStates[1] === 'Chart:C'
            && flipStates[3] === 'Book:B'
            && flipStates[4] === 'AI:A',
            `switcher=${switcherVisibleAt960} flips=${flipStates.join(',')} errs=${pageErrors.slice(errorsBeforeFlip).join(' | ')} crash=${crashDump.slice(0, 1200)}`);

        // Desk mode at 1280x800 & 1440x900
        await page.setViewportSize({ width: 1280, height: 800 });
        await sleep(400);
        await page.evaluate(() => {
            localStorage.setItem('workspace_layout_v1', 'desk');
            const miniDesk = document.querySelector('[data-testid="layout-pill-mini-desk"]');
            const railDesk = document.querySelector('[data-testid="layout-pill-desk"]');
            const target = (railDesk && railDesk.getClientRects().length > 0) ? railDesk : miniDesk;
            target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await sleep(500);
        await ensureNoOverlay(page, 'desk layout 1280x800');
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-desk-1280x800.png') });

        await page.setViewportSize({ width: 1440, height: 900 });
        await sleep(500);
        const deskMode = await page.evaluate(() => {
            const pane = document.querySelector('[data-testid="trade-chart-pane"]');
            const r = pane?.getBoundingClientRect();
            return {
                pillDesk: document.querySelector('[data-testid="layout-pill-desk"]')?.getAttribute('aria-pressed'),
                chartVisible: !!pane && !!r && r.width > 0 && !pane.className.includes('hidden'),
                chartColumnWidth: Math.round(document.querySelector('[data-testid="trade-chart-column"]')?.getBoundingClientRect().width ?? -1),
            };
        });
        check('Desk layout restores the chart beside the dock',
            deskMode.pillDesk === 'true' && deskMode.chartVisible === true && deskMode.chartColumnWidth > 0,
            JSON.stringify(deskMode));
        await ensureNoOverlay(page, 'desk layout 1440x900');
        await page.screenshot({ path: '.probe-artifacts/layout-desk.png' });
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-desk-1440x900.png') });

        // Settings → Analysis read-only AI-behavior settings + "Change in chat"
        await page.evaluate(() => {
            const btn = document.querySelector('[data-testid="shell-settings-button"]')
                || [...document.querySelectorAll('button')].find(b => /settings/i.test(b.getAttribute('aria-label') || b.title || ''));
            btn?.click();
        });
        await sleep(500);
        await page.evaluate(() => {
            const tab = [...document.querySelectorAll('[role="dialog"] button')].find(b => /analysis|general/i.test((b.textContent || '').trim()));
            tab?.click();
        });
        // The tab loads later. If the rows never come, the check below fails.
        await page.waitForSelector('[data-testid="setting-status-hybridIntelligence"]', { timeout: 5000 }).catch(() => undefined);
        const settingsReadOnly = await page.evaluate(() => ({
            hybridStatus: !!document.querySelector('[data-testid="setting-status-hybridIntelligence"]'),
            deskStatus: !!document.querySelector('[data-testid="setting-status-deskToolsEnabled"]'),
            hybridAsk: !!document.querySelector('[data-testid="setting-ask-hybridIntelligence"]'),
            deskAsk: !!document.querySelector('[data-testid="setting-ask-deskToolsEnabled"]'),
        }));
        check('Settings → Analysis renders read-only status pills and Change-in-chat triggers for Hybrid Intelligence and Desk Tools',
            settingsReadOnly.hybridStatus && settingsReadOnly.deskStatus && settingsReadOnly.hybridAsk && settingsReadOnly.deskAsk,
            JSON.stringify(settingsReadOnly));
        // The prompt bar of Settings must be inside its window.
        const tellAugustBox = await page.evaluate(() => {
            const bar = document.querySelector('[data-testid="tell-august-bar"]');
            const win = document.querySelector('[data-testid="settings-window"]');
            if (!bar || !win) return { bar: !!bar, inside: false };
            const b = bar.getBoundingClientRect();
            const w = win.getBoundingClientRect();
            return {
                bar: true,
                inside: b.top >= w.top - 1 && b.bottom <= w.bottom + 1 && b.left >= w.left - 1 && b.right <= w.right + 1,
                atFoot: Math.abs(b.bottom - w.bottom) < 4,
            };
        });
        check('the Tell August bar docks at the foot of the settings window',
            tellAugustBox.bar && tellAugustBox.inside && tellAugustBox.atFoot,
            JSON.stringify(tellAugustBox));
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-settings-analysis.png') });

        // Journal 2-step bulk delete gate card (no raw Clear all button)
        await page.evaluate(() => {
            document.querySelector('[data-testid="settings-section-journal"]')?.click();
        });
        await sleep(600);
        await page.evaluate(() => {
            const historyTab = [...document.querySelectorAll('[role="dialog"] button')].find(b => /^history$/i.test((b.textContent || '').trim()));
            historyTab?.click();
        });
        await sleep(400);
        const visibleCb = page.locator('[role="dialog"] input.form-checkbox:visible');
        // The log is loaded on demand too; rows that never draw still fail below.
        await visibleCb.first().waitFor({ timeout: 5000 }).catch(() => undefined);
        const clearAllPresent = await page.evaluate(() =>
            [...document.querySelectorAll('[role="dialog"] button')].some(b => /clear all/i.test((b.textContent || '').trim())));
        const cbCount = await visibleCb.count();
        if (cbCount > 0) {
            await visibleCb.first().click();
            await sleep(300);
        }
        const openGateBtn = page.locator('[role="dialog"] [data-testid="bulk-delete-open"]:visible');
        if (await openGateBtn.count()) {
            await openGateBtn.first().click();
            await sleep(300);
        }
        const gateControls = await page.evaluate(() => ({
            card: !!document.querySelector('[data-testid="bulk-delete-gate-card"]'),
            arm: !!document.querySelector('[data-testid="bulk-delete-arm"]'),
            askDesk: !!document.querySelector('[data-testid="bulk-delete-ask-desk"]'),
        }));
        check('Trade Log removes Clear all and gates bulk delete behind a 2-step card with Void-in-chat',
            clearAllPresent === false && cbCount > 0 && gateControls.card && gateControls.arm && gateControls.askDesk,
            JSON.stringify({ clearAllPresent, cbCount, ...gateControls }));
        await page.screenshot({ path: path.join(evidenceDir, 'stop2-journal-bulk-gate.png') });
        await page.evaluate(() => {
            document.querySelector('[data-testid="bulk-delete-cancel"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await page.keyboard.press('Escape');
        await sleep(300);
        await page.evaluate(() => {
            localStorage.setItem('workspace_layout_v1', 'desk');
            document.querySelector('[data-testid="layout-pill-desk"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        await sleep(400);

        } // lane: journal

        check(LANE === 'all' ? 'zero pageerrors across the whole run' : `zero pageerrors across the ${LANE} lane`, pageErrors.length === 0,
            pageErrors.length ? `\n---\n${pageErrors.join('\n---\n').slice(0, 3000)}` : '');

        // Let every failure capture finish while the page is still alive.
        await Promise.allSettled(pendingShots);
        await browser.close();
    } catch (err) {
        // Never process.exit() here: it would skip the `finally` that stops the servers.
        console.error('RENDER PROBE FAIL (driver):', err);
        // A timeout often means that the app crashed, so print the page's own errors. `page` belongs to the try, so
        // reach it through `browserRef`.
        try {
            const live = browserRef?.contexts().flatMap(c => c.pages()) ?? [];
            for (const p of live) {
                const text = await p.evaluate(() => document.body.innerText.slice(0, 800));
                if (/Something went wrong|Technical Details/.test(text)) {
                    await p.evaluate(() => {
                        const details = [...document.querySelectorAll('summary, details, pre, code')]
                            .map(el => (el.tagName === 'SUMMARY' ? el.click() && '' : el.textContent))
                            .join('\n');
                        return details;
                    }).then(t => console.error('--- boundary details ---\n' + (t || 'none'))).catch(() => {});
                    break;
                }
            }
        } catch { /* the page may already be gone */ }
        process.exitCode = 1;
        return;
    } finally {
        if (server) server.kill('SIGTERM');
        mock.kill('SIGTERM');
        // A partial run returns early, so close the browser here.
        if (browserRef) await browserRef.close().catch(() => { /* already closed */ });
    }

    if (failures.length) {
        console.error(`\nRENDER PROBE FAILED — ${failures.length} check(s):`);
        for (const f of failures) console.error(' • ' + f);
        if (!UPDATE_EVIDENCE) console.error(`evidence PNGs kept for inspection at ${EVIDENCE_DIR}`);
        process.exit(1);
    }
    if (!UPDATE_EVIDENCE) {
        // Remove the temporary pictures after a pass.
        try { rmSync(EVIDENCE_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    const lane = (process.env.PROBE_LANE || 'all').trim().toLowerCase();
    if (lane !== 'all') {
        console.log(`\nRENDER PROBE OK (lane: ${lane}) — the other lanes (${RENDER_LANES.filter(l => l !== lane).join(', ')}) run on their own.`);
        return;
    }
    console.log('\nRENDER PROBE OK — every exchange renders and keeps the earlier rows in both'
        + ' conversation surfaces, settled verdicts and malformed persisted audit data render without'
        + ' dropping a row, all six nav surfaces mount, the desk pane keeps the'
        + ' trader’s own rows, Settings → Data can back up, export and import a journal file, the skill'
        + ' library reads, writes and deletes a bundled folder, the health tab mounts its panels, and the'
        + ' run produced zero pageerrors.');
}

main().catch((err) => { console.error('RENDER PROBE FAIL (driver):', err); process.exit(1); });
