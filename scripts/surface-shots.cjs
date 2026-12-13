/** surface-shots — one screenshot per nav surface, at 1440, for the redesign spec.
 *  Reuses render-probe's seeding exactly (profile + mock provider + seeded
 *  verdicts/journal) so every surface has content to render. Writes PNGs to
 *  .probe-artifacts/surface-*.png. Read-only: drives the UI, asserts nothing. */
const path = require('path');
const { chromium } = require('@playwright/test');
const {
    ARTIFACTS, SWITCH_ID, sleep, probeConversation,
    startProbeServers, createProbePage, bootProbePage, clickSurfaceSwitch, seedSurface,
} = require('./surface-probe.cjs');

const PORT = process.env.PROBE_PORT ? Number(process.env.PROBE_PORT) : 4191;
const MOCK_PORT = process.env.MOCK_PORT ? Number(process.env.MOCK_PORT) : 8791;
// SHOTS_EMPTY=1 profiles with no conversation, so the Agents surface's empty
// state can be looked at rather than asserted.
const SHOTS_EMPTY = !!process.env.SHOTS_EMPTY;

// A skill FILE in the notebook store, so the Skills surface's catalog has a
// row to open: without it `ui-skill-reader` photographs an empty catalog, and
// the shot named for the reader is a picture of nothing. The folder table is
// required — `isSkillFile` resolves a file's folder BY ID, and a blob with
// `folders: []` lists no skill at all.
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

// A populated journal so the Journal surface has rows, and a chat so the
// Agents surface renders a thread — the spec must judge real screens.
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
    // LIVE_BASE=http://127.0.0.1:3000 attaches to an ALREADY-RUNNING dev server
    // instead of spawning a competing vite (strictPort would just die). The
    // browser context is still throwaway — seeding never touches a real profile.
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
        // SHOTS_EMPTY=1 leaves the profile with no conversation, so the
        // Agents surface's empty state — the one screen the reference is most
        // recognisable for — can actually be looked at rather than asserted.
        await seedSurface(page, {
            base: servers.base,
            mockPort: MOCK_PORT,
            conversation: shotConversation(),
            memoryFiles: shotMemoryFiles(),
            empty: SHOTS_EMPTY,
        });
        await bootProbePage(page, servers.base);
        // The exchange feed fills the chart and the ladder after the shell
        // mounts; a 2s settle sometimes photographed skeletons. Four seconds
        // is still a capture preference, not a gate.
        await sleep(4000);

        // The destination rows are gone — the title-bar switch is the navigation
        // now — so press the switch by surface id. The label→id map is written
        // out because a switch that no longer exists returns 'not found' and
        // would otherwise re-shoot whatever surface happened to be open.
        // Navigation lives in the rail; when it is put away the content bar's
        // expand button (or the Agents drawer's opener) is the way in. There is
        // no four-tab fallback to click.
        const navTo = async (name) => {
            const id = SWITCH_ID[name] || name;
            // The four record surfaces are SECTIONS of the Settings modal now —
            // the rail's Settings entry opens the modal and the modal's sidebar
            // entry picks the section. The same route render-probe drives; the
            // old direct `surface-switch-journal` click died with the rail
            // entries and made this sweep throw "no route".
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

        // The six surfaces, in the rail's own order. Skills and Memory joined
        // the sweep when they became surfaces (2026-11-08); a label that no
        // longer matches returns 'not found' and re-shoots whatever surface
        // happened to be open, which is the vacuous read every gate here exists
        // to catch.
        for (const surface of ['Analyze', 'Journal', 'Agents', 'Learning', 'Skills', 'Memory']) {
            const how = await navTo(surface);
            // A failed navigation must THROW, not re-shoot whatever surface
            // happened to be open: the sweep would otherwise file a capture of
            // the wrong screen under the right name, the vacuous read the census
            // documents for every other surface.
            if (how === 'not found') throw new Error(`surface-shots: no route to ${surface}`);
            await sleep(2500); // let lazy chunks + data settle
            await page.screenshot({ path: path.join(ARTIFACTS, `surface-${surface.toLowerCase()}.png`) });
            console.log(`  ${surface}: ${how} -> surface-${surface.toLowerCase()}.png`);
        }
        // The Agents surface's switch, shot as the destination it reaches: the
        // chart with the Chart AI dock carrying the SAME conversation. Judging
        // "is this as clean as Claude" off the thread alone would miss the one
        // hop this surface has.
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
        // Settings modal — opened the way a person does: the rail's Settings
        // entry (the one Settings control on every surface), falling back to
        // the account row's gear. There is no #/settings hash route, and the
        // overlay mounts outside <main> regardless. The title-bar gear was
        // removed at the owner's request; Ctrl+, remains the global shortcut.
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

        // ── The states the reference is drawn in, not just the surfaces ──
        // Comparing "is this Claude" against four root screenshots misses the
        // parts the reference actually shows: a record open in the right panel,
        // a disclosure expanded, a settings section other than the first, the
        // picker the composer opens. Each step below presses the real control;
        // a step that cannot find it says so in the log rather than re-shooting
        // whatever is already on screen.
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

        // A skill document, read in the Skills surface's library — the
        // reference's SKILL.md view. The surface is navigated to, then a row is
        // pressed.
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

        // The composer's model chip. Pressed by its own testid, not by its text:
        // the label is the model's name, which changes with whatever is selected,
        // and a text match would report `missing` on a machine that has a model
        // picked while still shooting the previous state under a new name.
        how = await press('[data-testid="composer-model-chip"]', 1200);
        await shoot('ui-model-picker', how);
        await page.keyboard.press('Escape');
        await sleep(500);

        // Settings on a section that is not the first — the reference's Memory
        // list is what the Memory surface's own notebook is compared against.
        // The gear now lives only in the Agents account row (the title-bar gear
        // was removed) and Ctrl+, is the global route; a selector list keeps
        // this from silently shooting the open surface again.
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

        // The empty conversation: the reference's hero + composer at rest. One
        // press now — `New` used to open a menu whose first item was this.
        how = await press('[data-testid="rail-new-chat"]', 1200);
        await shoot('ui-chat-empty', how);

        // The states that exist only after an interaction, and that no numeric
        // gate can vouch for: the revealed search field, the compact timeframe
        // menu, the collapsed column, and the phone layout.
        await navTo('Agents');
        await sleep(1400);
        how = await press('[data-testid="rail-search-toggle"]', 700);
        await shoot('ui-search-open', how);
        await page.keyboard.press('Escape');
        how = await press('[data-testid="tf-compact"]', 700);
        await shoot('ui-tf-menu-open', how);
        await page.keyboard.press('Escape');
        // The hide control lives IN the sidebar (after RECENT): it puts the
        // whole rail away, and the title-row toggle is the way back.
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
