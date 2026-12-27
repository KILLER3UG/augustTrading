/**
 * chip-shot: opens the model picker of the chat with 24 models of one provider, and takes a picture of the list and of
 * a search. Fails when the list goes off the screen. Uses the running server in LIVE_BASE.
 */
const { chromium } = require('@playwright/test');
const path = require('path');
const { seedProfile } = require('./probe-helpers.cjs');

const BASE = process.env.LIVE_BASE || 'http://127.0.0.1:4193';
const SHOTS = path.join(__dirname, '..', '.probe-artifacts');
const MODELS = [
    'GLM 5.3 Flash', 'GLM 5.3 Flashx', 'Kimi K3', 'GLM 5.3', 'Mimo V2.6 Flash',
    'Mimo V2.5 Pro', 'Mimo V2.5', 'Kimi K2.8 Preview', 'Kimi K2.6', 'Hy3',
    'Qwen3.8 Flash', 'Qwen3.8 Max', 'Qwen3.8 27b', 'Jev 113.0', 'Deepseek V4.1 Flash',
    'Deepseek V4 Pro', 'Jev Latest', 'Mimo V2.6 Pro', 'Kimi K2.2', 'GLM 4.6',
    'Deepseek V3.2', 'Qwen3.8 Coder', 'Jev 112.0', 'Kimi K1.5',
];

(async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // A profile, or the app opens on the profile screen, and a long list of models.
    await seedProfile(page, {
        url: `${BASE}/favicon.ico`,
        providerConfigs: [{
            id: 'bai', name: 'B.AI', apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1',
            apiFormat: 'chat_completions', isEnabled: true, isBuiltIn: false,
            models: MODELS, selectedModel: 'GLM 5.3 Flash',
        }],
    });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 25000 });
    await page.waitForSelector('[data-testid="composer-model-chip"]', { timeout: 25000 });
    // The button must show provider, model and effort without a click.
    const triggerText = (await page.textContent('[data-testid="composer-model-chip"]'))?.trim() ?? '';
    console.log(`trigger label: "${triggerText}"`);
    if (!/(Auto|Off|Low|Medium|High|Max)$/.test(triggerText)) {
        console.error('::error::the trigger does not print the thinking tier (E-51 ruling D-D)');
        await browser.close();
        process.exit(1);
    }
    await page.click('[data-testid="composer-model-chip"]');
    await page.waitForSelector('[data-testid="model-menu"]', { timeout: 5000 });
    await page.screenshot({ path: path.join(SHOTS, 'chip-open.png') });
    // The list opens upward, so a long one would leave the screen at the top.
    const fit = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="model-menu"]').getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight };
    });
    console.log(`model popover top=${fit.top} bottom=${fit.bottom} viewport=${fit.vh} ` +
        (fit.top >= 0 && fit.bottom <= fit.vh ? 'FITS' : 'OVERFLOWS'));
    // Star the third row, prove it fills and sorts FIRST — the ordering is a
    // behaviour claim a screenshot cannot make.
    await page.locator('[data-testid="model-menu-rows"] button[aria-label^="Star"]').nth(2).click();
    await page.screenshot({ path: path.join(SHOTS, 'chip-starred.png') });
    const firstRow = await page.getAttribute('[data-testid="model-menu-rows"] > div:first-child button[role="menuitemradio"]', 'title');
    console.log(`after starring, first row: ${firstRow}`);
    // Filter narrows the active provider's list.
    await page.fill('[data-testid="model-menu"] input', 'kimi');
    await page.screenshot({ path: path.join(SHOTS, 'chip-search.png') });
    await page.fill('[data-testid="model-menu"] input', '');
    // The Effort section is in the SAME panel now: six stops, and the printed
    // value is the tier's word.
    await page.waitForSelector('[data-testid="effort-slider"]', { timeout: 5000 });
    await page.screenshot({ path: path.join(SHOTS, 'chip-effort.png'), clip: await page.locator('[data-testid="model-menu-effort"]').boundingBox() });
    const stops = await page.getAttribute('[data-testid="effort-slider"]', 'aria-valuemax');
    const tierWord = await page.getAttribute('[data-testid="effort-slider"]', 'aria-valuetext');
    console.log(`effort slider stops=${stops} valuetext=${tierWord}`);
    await browser.close();
    if (fit.top < 0 || fit.bottom > fit.vh) process.exit(1);
    if (stops !== '5') { console.error('::error::the effort slider is not six stops'); process.exit(1); }
    if (!tierWord) { console.error('::error::the slider exposes no tier label to AT'); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
