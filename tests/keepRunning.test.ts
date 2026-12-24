/** Closing the window hides August to the tray only while something is watching. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installStorageShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
const { JSDOM } = createRequire(import.meta.url)('jsdom');
const dom = new JSDOM('<div></div>', { url: 'http://localhost' });
const said: boolean[] = [];
Object.defineProperty(dom.window, 'localStorage', { value: storage });
Object.assign(dom.window, { electronAPI: { setKeepRunning: async (on: boolean) => { said.push(on); } } });
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
for (const k of ['HTMLElement', 'HTMLIFrameElement', 'Node', 'Element']) Object.assign(globalThis, { [k]: dom.window[k] });

const { createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { useWatchNotifications } = await import('../src/hooks/useWatchNotifications');
const triggers = await import('../src/services/trade/triggerService');
const { parseTriggerCondition } = await import('../src/services/trade/triggerCore');

const toast = { info: () => {} } as unknown as Parameters<typeof useWatchNotifications>[0];
const App = (): null => { useWatchNotifications(toast); return null; };
const settled = async (want: boolean): Promise<void> => {
    for (let i = 0; i < 500 && said.at(-1) !== want; i += 1) await new Promise(r => setTimeout(r, 20));
    assert.equal(said.at(-1), want);
};
const arm = (raw: Record<string, unknown>): string => {
    const parsed = parseTriggerCondition(raw);
    assert.ok(parsed.ok);
    const made = triggers.createTrigger({ condition: parsed.condition, instruction: 'tell me' });
    assert.ok(made.ok);
    return made.trigger.id;
};

it('a standing alert keeps August running, a rule for the desk does not', async () => {
    const rule = arm({ kind: 'before_commit', require_tool: 'trade_math' });
    const root = createRoot(document.createElement('div'));
    try {
        root.render(createElement(App));
        await settled(false);
        const alert = arm({ kind: 'market_scan' });
        await settled(true);
        triggers.removeTrigger(alert);
        await settled(false);
    } finally {
        root.unmount();
        triggers.removeTrigger(rule);
    }
});
