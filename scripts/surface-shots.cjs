/**
 * surface-shots: takes a picture of every page at width 1440, into .probe-artifacts/surface-*.png. Uses the same test
 * profile as render-probe. It checks nothing.
 */
const path = require('path');
const { chromium } = require('@playwright/test');
const {
    ARTIFACTS, SWITCH_ID, sleep, probeConversation,
    startProbeServers, createProbePage, bootProbePage, clickSurfaceSwitch, seedSurface,
} = require('./surface-probe.cjs');

const PORT = process.env.PROBE_PORT ? Number(process.env.PROBE_PORT) : 4191;
const MOCK_PORT = process.env.MOCK_PORT ? Number(process.env.MOCK_PORT) : 8791;
// SHOTS_EMPTY=1 leaves out the chat, to see the empty Agents page.
const SHOTS_EMPTY = !!process.env.SHOTS_EMPTY;

// A skill file, so that the Skills page has something to open. The folders are needed, because `isSkillFile` finds a
// file's folder by id.
function shotMemoryFiles() {
    return {
        version: 1,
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
            id: 'shot-skill-1',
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
                '---',
                '**When:** the first breakout of the session on thin volume',
                '**What I do:** fade it back inside the range.',
            ].join('\n'),
            folderId: 'skills',
            enabled: true,
            createdAt: new Date(Date.now() - 1500 * 60000).toISOString(),
            updatedAt: new Date(Date.now() - 1500 * 60000).toISOString(),
        }],
    };
}

// Journal rows and a chat, so that the pages have content.
const shotConversation = () => probeConversation({
    id: 'shot-conv', title: 'Shot seeded',
    extra: {
        thoughtProcesses: { mock: 'The reclaim held above the shelf and sell-side was thin; the 1h and 4h reads agree.' },
        runStats: {
            runId: 'surface-run',
            startedAt: new Date(Date.now() - 122000).toISOString(),
            finishedAt: new Date(Date.now() - 110000).toISOString(),
            durationMs: 12_000,
        },
    },
});

async function main() {
    // LIVE_BASE=http://127.0.0.1:3000 uses a server that is already running. The browser profile is still a temporary
    // one.
    const servers = await startProbeServers({
        port: PORT, mockPort: MOCK_PORT, liveBase: process.env.LIVE_BASE || null,
    });
    let browser;
    try {
        if (!servers.up) {
            console.error('SURFACE SHOTS FAIL: server/mock did not come up');
            process.exitCode = 1; return;
        }
        browser = await chromium.launch({ headless: true });
        const errors = [];
        const page = await createProbePage(browser, (e) => errors.push(String(e)));
        await seedSurface(page, {
            base: servers.base,
            mockPort: MOCK_PORT,
            conversation: shotConversation(),
            memoryFiles: shotMemoryFiles(),
            empty: SHOTS_EMPTY,
        });
        await bootProbePage(page, servers.base);
        // The chart fills after the page opens. Shorter waits sometimes gave pictures without data.
        await sleep(4000);

        // Go to a page by its id. The buttons are in the sidebar; when that is hidden, open it first.
        const navTo = async (name) => {
            const id = SWITCH_ID[name] || name;
            // The journal and the other records are sections of the Settings window.
            if (id !== 'trade' && id !== 'agents') {
                await page.evaluate(() => {
                    const railEntry = document.querySelector('[data-testid="surface-switch-settings"]');
                    const gear = document.querySelector('[data-testid="nav-settings"]');
                    (railEntry || gear)?.click();
                });
                await sleep(600);
                const picked = await page.evaluate((sectionId) => {
                    const map = { journal: 'journal', learn: 'learning-accuracy', skills: 'skills', memory: 'memory' };
                    const el = document.querySelector(`[data-testid="settings-section-${map[sectionId] || sectionId}"]`);
                    if (!el) return 'missing';
                    el.click();
                    return 'clicked';
                }, id);
                await sleep(900);
                return picked === 'clicked' ? 'clicked' : 'not found';
            }
            // Leaving a section means leaving the modal: close it first, or the
            // overlay swallows the rail click this surface needs.
            await page.evaluate(() => {
                const close = Array.prototype.slice.call(document.querySelectorAll('button'))
                    .find(b => (b.getAttribute('aria-label') || '') === 'Close settings');
                if (close) close.click();
            });
            await sleep(400);
            let how = (await clickSurfaceSwitch(page, id)) ? 'clicked' : 'missing';
            if (how === 'clicked') return 'clicked';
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
                if (!toggle) return 'not found';
                toggle.click();
                return 'clicked';
            });
            if (revealed !== 'clicked') return 'not found';
            await sleep(300);
            how = (await clickSurfaceSwitch(page, id)) ? 'clicked' : 'missing';
            if (how === 'clicked') {
                await page.evaluate(() => {
                    if (window.innerWidth < 1024) {
                        document.querySelector('[data-testid="shell-rail-backdrop"]')?.click();
                    }
                });
                return 'clicked';
            }
            return 'not found';
        };

        // The pages in the order of the sidebar.
        for (const surface of ['Analyze', 'Journal', 'Agents', 'Learning', 'Skills', 'Memory']) {
            const how = await navTo(surface);
            // Fail when a page can't be opened, or the picture would show the wrong one.
            if (how === 'not found') throw new Error(`surface-shots: no route to ${surface}`);
            await sleep(2500); // let lazy chunks + data settle
            await page.screenshot({ path: path.join(ARTIFACTS, `surface-${surface.toLowerCase()}.png`) });
            console.log(`  ${surface}: ${how} -> surface-${surface.toLowerCase()}.png`);
        }
        // The switch from Agents to the chart, with the same chat beside it.
        await navTo('Agents');
        await sleep(1200);
        const pill = page.locator('[data-testid="layout-pill-desk"]');
        if (await pill.count()) {
            await pill.first().click();
            await sleep(2500);
            await page.screenshot({ path: path.join(ARTIFACTS, 'surface-hop-chart-ai.png') });
            console.log('  Chat → Chart AI hop -> surface-hop-chart-ai.png');
            await page.locator('[data-testid="layout-pill-chat"]').first().click();
            await sleep(800);
        } else {
            console.log('  Chat → Chart AI hop: NO SWITCH FOUND');
        }
        // Settings, opened with its button in the sidebar, or else the one in the account row. It has no address of its
        // own.
        await page.evaluate(() => {
            const railEntry = document.querySelector('[data-testid="surface-switch-settings"]');
            const gear = document.querySelector('[data-testid="nav-settings"]');
            (railEntry || gear)?.click();
        });
        await page.waitForSelector('[aria-labelledby="settings-title"]', { timeout: 15000 });
        await sleep(1500);
        await page.screenshot({ path: path.join(ARTIFACTS, 'surface-settings.png') });
        console.log('  Settings -> surface-settings.png');
        // The skill library is the Skills surface now, shot in the sweep above.
        await page.keyboard.press('Escape');
        await sleep(800);

        // ── Open states ── A record in the side panel, an open section, another part of Settings, the model picker. A
        // step that finds no button says so.
        const shoot = async (name, how) => {
            await page.screenshot({ path: path.join(ARTIFACTS, `${name}.png`) });
            console.log(`  ${name}: ${how} -> ${name}.png`);
        };
        const press = async (selector, ms = 1200) => {
            const hit = await page.evaluate((sel) => {
                const el = document.querySelector(sel);
                if (!el) return 'missing';
                el.click();
                return 'clicked';
            }, selector);
            await sleep(ms);
            return hit;
        };

        // A skill, opened from the list.
        await navTo('Skills');
        await sleep(1800);
        let how = await press('[data-testid="skills-catalog-card"]', 1500);
        await shoot('ui-skill-reader', how);

        // The audit disclosure under a settled verdict: August's answer to the
        // reference's collapsible "Ran a command" stack.
        await navTo('Agents');
        await sleep(1500);
        how = await press('[data-testid="agent-thread"] details summary', 900);
        await shoot('ui-chat-audit-open', how);

        // By its testid, because its text is the name of the chosen model.
        how = await press('[data-testid="composer-model-chip"]', 1200);
        await shoot('ui-model-picker', how);
        await page.keyboard.press('Escape');
        await sleep(500);

        // Settings at its Memory section.
        await press('[data-testid="nav-settings"]', 1500);
        how = await page.evaluate(() => {
            const hit = [...document.querySelectorAll('[aria-labelledby="settings-title"] button')]
                .find(b => /^Memory$/i.test((b.textContent || '').trim()));
            if (!hit) return 'missing';
            hit.click();
            return 'clicked';
        });
        await sleep(1500);
        await shoot('ui-settings-memory', how);
        await page.keyboard.press('Escape');

        // An empty chat.
        how = await press('[data-testid="rail-new-chat"]', 1200);
        await shoot('ui-chat-empty', how);

        // States that appear only after a click: search, the timeframe menu, the hidden sidebar and the phone layout.
        await navTo('Agents');
        await sleep(1400);
        how = await press('[data-testid="rail-search-toggle"]', 700);
        await shoot('ui-search-open', how);
        await page.keyboard.press('Escape');
        how = await press('[data-testid="tf-compact"]', 700);
        await shoot('ui-tf-menu-open', how);
        await page.keyboard.press('Escape');
        // The hide button puts the sidebar away, and the one in the title row brings it back.
        how = await press('[data-testid="conversation-hide"]', 900);
        await shoot('ui-chat-collapsed', how);
        await press('[data-testid="nav-rail-toggle-header"]', 900);

        await page.setViewportSize({ width: 430, height: 860 });
        await sleep(1200);
        await navTo('Agents');
        await sleep(1600);
        await page.screenshot({ path: path.join(ARTIFACTS, 'ui-phone-chat.png') });
        console.log('  ui-phone-chat (430px) -> ui-phone-chat.png');
        await navTo('Analyze');
        await sleep(2000);
        await page.screenshot({ path: path.join(ARTIFACTS, 'ui-phone-trade.png') });
        console.log('  ui-phone-trade (430px) -> ui-phone-trade.png');
        await page.setViewportSize({ width: 1440, height: 900 });

        console.log(`pageerrors: ${errors.length}`);
        if (errors.length) console.log(errors.slice(0, 3).join('\n'));
    } catch (err) {
        console.error('SURFACE SHOTS FAIL:', err && err.stack || err);
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
        servers.stop();
    }
}
main().catch((e) => { console.error(e); process.exit(1); });
