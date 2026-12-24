/** The age under an answer moves while the chat sits untouched. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<div></div>');
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
for (const k of ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Element']) Object.assign(globalThis, { [k]: dom.window[k] });

const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ProvLine } = await import('../src/components/trade/panels/ProvLine');
const { downloadPercent } = await import('../src/utils/updateAvailability');

/** A busy machine paints late, so look until it is there (10 s at most). */
const painted = async (box: HTMLElement, want: RegExp): Promise<void> => {
    for (let i = 0; i < 500 && !want.test(box.textContent ?? ''); i += 1) await new Promise(r => setTimeout(r, 20));
    assert.match(box.textContent ?? '', want);
};

it('an answer left on screen grows older without a render from its parent', async () => {
    const realNow = Date.now;
    const box = document.createElement('div');
    const root = createRoot(box);
    const at = realNow() - 7 * 3_600_000;
    try {
        root.render(createElement(ProvLine, { entry: { id: 'a', role: 'ai', text: 'x', speaker: 'Max', at } as never }));
        await painted(box, /\b7h ago/);
        Date.now = () => realNow() + 12 * 3_600_000;
        await painted(box, /19h ago/);
    } finally {
        Date.now = realNow;
        root.unmount();
    }
});

it('a download is shown in whole percents', () => {
    assert.equal(downloadPercent(11.496287292653475), 11);
    assert.equal(downloadPercent(99.9), 99, 'not finished until it is');
    assert.equal(downloadPercent(100), 100);
    assert.deepEqual([0, 0.4, NaN, undefined].map(downloadPercent), [null, null, null, null], 'nothing to show yet');
});
