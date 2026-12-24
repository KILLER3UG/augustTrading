/** Settings › Profile › Updates: the row says what is true and offers the next step. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installStorageShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<div></div>', { url: 'http://localhost' });
const pressed: string[] = [];
let status: Record<string, unknown> = {};
Object.defineProperty(dom.window, 'localStorage', { value: storage });
Object.assign(dom.window, { electronAPI: {
    getUpdateStatus: async () => status,
    checkForUpdates: async () => { pressed.push('check'); },
    downloadUpdate: async () => { pressed.push('download'); },
    installUpdate: async () => { pressed.push('install'); },
} });
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
for (const k of ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Element']) Object.assign(globalThis, { [k]: dom.window[k] });

const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: ProfileTab } = await import('../src/components/settings/tabs/ProfileTab');

/** The row for one updater state: its words, its buttons, and what each press does. */
const row = async (next: Record<string, unknown>): Promise<{ text: string; buttons: string[]; does: string[] }> => {
    status = { progress: 0, version: '9.9.9', error: null, lastCheckedAt: Date.now(), ...next };
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    try {
        root.render(createElement(ProfileTab, { tab: { username: 'T', setActiveTab: () => {} } as never }));
        const line = (): Element | null => box.querySelector('[data-testid="profile-update-status"]');
        for (let i = 0; i < 500 && !/Checked/.test(line()?.textContent ?? ''); i += 1) await new Promise(r => setTimeout(r, 20));
        const buttons = [...box.querySelectorAll<HTMLButtonElement>('button[data-testid^="profile-"]')];
        pressed.length = 0;
        buttons.forEach(b => b.click());
        await new Promise(r => setTimeout(r, 20));
        return { text: line()?.textContent ?? '', buttons: buttons.map(b => b.textContent ?? ''), does: [...pressed] };
    } finally {
        root.unmount();
        box.remove();
    }
};

it('a found update offers its download, and nothing claims to download before that', async () => {
    const found = await row({ status: 'available' });
    assert.match(found.text, /Update v9\.9\.9 found/);
    assert.doesNotMatch(found.text, /downloading|starting/i);
    assert.deepEqual(found.buttons, ['Download']);
    assert.deepEqual(found.does, ['download']);
});

it('every other state has one button that does what it says, or none to press', async () => {
    assert.deepEqual((await row({ status: 'upToDate' })).does, ['check']);
    assert.deepEqual((await row({ status: 'downloading', progress: 40 })).does, []);
    const ready = await row({ status: 'downloaded' });
    assert.deepEqual([ready.buttons, ready.does], [['Restart to update'], ['install']]);
});
