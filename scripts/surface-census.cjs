/** surface-census — measured facts about every rendered surface, straight from
 *  the DOM (no eyes). Drives the app the way surface-shots does, then dumps a
 *  JSON census per surface: text-leaf count, the type-ramp distribution, radius
 *  distribution, heading tags, overflow, and the region skeleton. This is the
 *  evidence layer for the redesign spec — a screenshot can be misread, a
 *  getComputedStyle cannot. Read-only: asserts nothing, modifies nothing. */
const path = require('path');
const { chromium } = require('@playwright/test');
const {
    ARTIFACTS, SWITCH_ID, sleep, probeConversation,
    startProbeServers, createProbePage, bootProbePage, clickSurfaceSwitch, seedSurface,
} = require('./surface-probe.cjs');

const PORT = process.env.PROBE_PORT ? Number(process.env.PROBE_PORT) : 4192;
const MOCK_PORT = process.env.MOCK_PORT ? Number(process.env.MOCK_PORT) : 8792;

// The census function, run inside the page. Scoped to ONE surface root:
// surfaces mount outside <main> (the overlays rule in AGENTS.md), so the old
// main-scoped measurement reported zeros for every surface but Learn and
// re-reported Learn for the Settings overlay.
const census = (rootSel) => {
    const cs = (el) => window.getComputedStyle(el);
    const px = (v) => Math.round(parseFloat(v) || 0);
    const scope = document.querySelector(rootSel)
        || document.querySelector('main')
        || document.body;
    const q = (sel) => [...scope.querySelectorAll(sel)];
    // Text leaves: elements whose direct text is non-empty and which have no
    // element children with their own text (i.e. the actual glyph carriers).
    const leaves = q('*').filter((el) => {
        const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim())
            .map((n) => n.textContent.trim()).join('');
        if (!own) return false;
        return ![...el.children].some((c) => c.textContent.trim());
    });
    const ramp = {};
    const radii = {};
    const headings = { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0 };
    const sizes = {};
    let smallPx = 0;
    for (const el of leaves) {
        const s = cs(el);
        const fs = px(s.fontSize);
        sizes[fs] = (sizes[fs] || 0) + 1;
        if (fs <= 11) smallPx++;
        // Map the computed px back onto the ramp role name where we can.
        const cls = el.className && String(el.className);
        const role = (cls.match(/text-ui-([a-z0-9]+)/) || [])[1];
        if (role) ramp[role] = (ramp[role] || 0) + 1;
    }
    for (const el of q('*')) {
        const cls = String(el.className || '');
        const m = cls.match(/rounded-([a-z0-9-]+)/);
        if (m) radii[m[1]] = (radii[m[1]] || 0) + 1;
    }
    q('h1, h2, h3, h4, h5, h6')
        .forEach((h) => { headings[h.tagName.toLowerCase()]++; });
    // Overflow.
    const vw = window.innerWidth;
    let worstOver = 0;
    for (const el of q('*')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        const over = r.right - vw;
        if (over > worstOver) worstOver = over;
    }
    // Region skeleton: the direct-ish structural children with a label.
    const region = (el) => {
        const tid = el.getAttribute && el.getAttribute('data-testid');
        return tid ? `[${tid}]` : el.tagName.toLowerCase();
    };
    const topRegions = [...scope.children].map((c) => region(c)).slice(0, 12);
    const chars = leaves.reduce((n, el) => n + (el.textContent || '').trim().length, 0);
    const longStrings = leaves.filter((el) => (el.textContent || '').trim().length > 60).length;
    // Clickable-size floor: controls under 24px tall.
    let smallControls = 0;
    q('button, [role="button"], a').forEach((b) => {
        const r = b.getBoundingClientRect();
        if (r.height > 0 && r.height < 24) smallControls++;
    });
    const tid = scope.getAttribute && scope.getAttribute('data-testid');
    return {
        root: scope === document.body ? 'body' : (tid ? `[${tid}]` : rootSel),
        leafCount: leaves.length,
        smallPx, sizes, ramp, radii, headings, worstOver: Math.round(worstOver),
        chars, longStrings, smallControls, topRegions,
        selectCount: q('select').length,
        tableCount: q('table').length,
    };
};

async function main() {
    const servers = await startProbeServers({ port: PORT, mockPort: MOCK_PORT });
    let browser;
    const out = {};
    try {
        if (!servers.up) {
            console.error('CENSUS FAIL: server/mock did not come up'); process.exitCode = 1; return;
        }
        browser = await chromium.launch({ headless: true });
        const page = await createProbePage(browser, (e) => console.error('PAGEERROR', String(e)));
        await seedSurface(page, {
            base: servers.base,
            mockPort: MOCK_PORT,
            conversation: probeConversation({ id: 'census-conv', title: 'Census seeded' }),
        });
        await bootProbePage(page, servers.base);
        await sleep(2000);

        // The destination rows are gone, so the switch IS the navigation. Pressed
        // by surface id, and a miss throws: this loop used to ignore navTo's
        // return value, which meant a broken route measured whichever surface
        // happened to be mounted and still reported a number.
        const navTo = async (name) => clickSurfaceSwitch(page, SWITCH_ID[name]);

        // Each surface is measured at its own root — not main, which some
        // surfaces never render inside.
        const ROOTS = {
            trade: '[data-testid="trade-view"]',
            journal: '[data-testid="journal-view"]',
            // The workspace merge: both desk routes render the ONE workspace.
            chat: '[data-testid="trade-view"]',
            agents: '[data-testid="trade-view"]',
            learn: '[data-testid="learn-view"]',
            // Skills and Memory are surfaces now (2026-11-08). All three panels
            // mount the SAME LearnView root, so the census measures the panel:
            // Skills at the Studio it promises, Memory at its notebook.
            skills: '[data-testid="studio-view"]',
            memory: '[data-testid="learn-memory"]',
        };
        for (const surface of ['Analyze', 'Journal', 'Agents', 'Learning', 'Skills', 'Memory']) {
            if (!await navTo(surface)) throw new Error(`no switch entry for ${surface}`);
            const sel = ROOTS[surface.toLowerCase()];
            const ok = await page.waitForSelector(sel, { timeout: 15000 })
                .then(() => true).catch(() => false);
            await sleep(1500);
            out[surface.toLowerCase()] = await page.evaluate(census, ok ? sel : 'main');
        }
        // Settings is an overlay mounted outside <main> and has no hash route:
        // open it with the global Ctrl+, shortcut — the title-bar gear was
        // removed and the Agents account row is not mounted on every surface —
        // measure its own dialog root, close it.
        await page.keyboard.down('Control');
        await page.keyboard.press(',');
        await page.keyboard.up('Control');
        const dlg = '[aria-labelledby="settings-title"]';
        const dlgOk = await page.waitForSelector(dlg, { timeout: 15000 })
            .then(() => true).catch(() => false);
        await sleep(1500);
        out.settings = await page.evaluate(census, dlgOk ? dlg : 'main');
        await page.keyboard.press('Escape');
        await sleep(800);
        const { writeFileSync, mkdirSync } = require('fs');
        mkdirSync(ARTIFACTS, { recursive: true });
        writeFileSync(path.join(ARTIFACTS, 'census-1440.json'), JSON.stringify(out, null, 2));
        console.log(JSON.stringify(out, null, 2));
    } catch (err) {
        console.error('CENSUS FAIL:', err && err.stack || err); process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
        servers.stop();
    }
}
main().catch((e) => { console.error(e); process.exit(1); });
