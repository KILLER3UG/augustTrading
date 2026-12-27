/**
 * The window is dragged by `data-tauri-drag-region`, never by CSS. For CSS, WebView2 makes about 38 small windows
 * around the buttons and moves them on every price change, until the app stops answering.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dirname, '..', 'src');

it('no style or component declares a CSS drag area', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(f => /\.(css|tsx?)$/.test(f));
    assert.ok(files.includes('index.css'));
    const found = files.filter(f => /app-region\s*:|AppRegion/.test(readFileSync(join(SRC, f), 'utf8')));
    assert.deepEqual(found, []);
});

it('the bar and its slot still drag the window', () => {
    const bar = readFileSync(join(SRC, 'components/shell/TitleBar.tsx'), 'utf8');
    assert.equal(bar.match(/^\s+data-tauri-drag-region$/gm)?.length, 2);
    // A bare attribute drags only from the element itself; the price block is all text.
    const ticker = readFileSync(join(SRC, 'components/trade/workspace/TickerBar.tsx'), 'utf8');
    assert.match(ticker, /data-tauri-drag-region=\{tickerInTitleBar \? 'deep' : undefined\}>\s+<div\s+key=\{tickFlash\.seq\}\s+data-testid="hero-price"/);
});
