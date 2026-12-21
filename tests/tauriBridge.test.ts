/**
 * tauriBridge: the Tauri adapter must expose the same surface as the Electron
 * preload, map every channel to its command, and stay a no-op outside Tauri.
 *
 * The Tauri internals are faked exactly as `@tauri-apps/api` uses them:
 * `invoke` for commands and `transformCallback` for event handlers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installWindowShim } from './helpers/testEnvironment';

installWindowShim();

type Internals = {
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    transformCallback: (callback: (event: { payload: unknown }) => void) => number;
};

const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const callbacks = new Map<number, (event: { payload: unknown }) => void>();
const eventIds = new Map<string, number>();
let nextCallbackId = 1;
let nextEventId = 1;

const internals: Internals = {
    invoke: async (cmd, args = {}) => {
        calls.push({ cmd, args });
        if (cmd === 'plugin:event|listen') {
            eventIds.set(String(args.event), nextEventId);
            return nextEventId++;
        }
        if (cmd === 'plugin:event|unlisten') return undefined;
        if (cmd === 'app_get_version') return '9.9.9';
        if (cmd === 'store_read') return { ok: true, value: 'stored' };
        if (cmd === 'provider_chat') return { ok: true, text: 'hi' };
        if (cmd === 'mcp_call_tool') return { ok: true, result: { echoed: true } };
        if (cmd === 'update_check') return { status: 'idle', progress: 0, version: null, error: null };
        if (cmd === 'local_models_cancel') return true;
        if (cmd === 'agent_clients_detect') return { clients: [{ id: 'antigravity', label: 'Antigravity', installed: true, connected: false, configPath: '~/.gemini/config/mcp_config.json', format: 'json' }] };
        if (cmd === 'agent_client_connect') return { ok: true, clientId: args.clientId, label: 'Antigravity', configPath: '~/.gemini/config/mcp_config.json', message: 'Connected' };
        return null;
    },
    transformCallback: (callback) => {
        const id = nextCallbackId++;
        callbacks.set(id, callback);
        return id;
    },
};

const globals = globalThis as unknown as Record<string, unknown>;
const win = globals.window as Record<string, unknown>;

const bridge = await import('../src/bridge/tauriBridge');

const api = (): Record<string, unknown> => win.electronAPI as Record<string, unknown>;

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const lastCall = (cmd: string): { cmd: string; args: Record<string, unknown> } => {
    const found = [...calls].reverse().find((call) => call.cmd === cmd);
    assert.ok(found, `expected a call to ${cmd}`);
    return found;
};

test('outside Tauri nothing is installed and the Tauri API is never loaded', async () => {
    assert.equal(bridge.isTauriRuntime(), false);
    assert.equal(await bridge.installTauriBridge(), false);
    assert.equal(win.electronAPI, undefined);
});

test('an existing Electron preload global is left untouched', async () => {
    const sentinel = { isElectron: true, fromElectron: true };
    win.__TAURI_INTERNALS__ = internals;
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    win.electronAPI = sentinel;
    assert.equal(bridge.isTauriRuntime(), true);
    assert.equal(await bridge.installTauriBridge(), false);
    assert.equal(win.electronAPI, sentinel);
    delete win.electronAPI;
});

test('inside Tauri the adapter is installed once with the preload shape', async () => {
    assert.equal(await bridge.installTauriBridge(), true);
    assert.equal(await bridge.installTauriBridge(), true);
    assert.equal(api().isElectron, true);
    assert.equal(typeof api().platform, 'string');
    for (const member of ['getVersion', 'setTitleBarOverlay', 'encryptSecret', 'decryptSecret', 'providerChat', 'cancelProviderChat', 'discoverModels', 'onProviderChunk', 'onUpdateStatus', 'checkForUpdates', 'downloadUpdate', 'installUpdate', 'quitNow', 'getUpdateStatus']) {
        assert.equal(typeof api()[member], 'function', member);
    }
    for (const group of ['store', 'repo', 'agentBridge', 'mcp', 'localModels']) {
        assert.equal(typeof api()[group], 'object', group);
    }
});

test('commands carry the preload payloads under their Tauri names', async () => {
    const getVersion = api().getVersion as () => Promise<string>;
    assert.equal(await getVersion(), '9.9.9');
    assert.deepEqual(lastCall('app_get_version').args, {});

    const store = api().store as { read: (key: string) => Promise<unknown>; write: (key: string, value: string) => Promise<unknown> };
    assert.deepEqual(await store.read('k'), { ok: true, value: 'stored' });
    assert.deepEqual(lastCall('store_read').args, { key: 'k' });
    await store.write('k', 'v');
    assert.deepEqual(lastCall('store_write').args, { key: 'k', value: 'v' });

    const providerChat = api().providerChat as (request: Record<string, unknown>) => Promise<unknown>;
    assert.deepEqual(await providerChat({ config: {}, messages: [] }), { ok: true, text: 'hi' });
    assert.deepEqual(lastCall('provider_chat').args, { request: { config: {}, messages: [] } });

    const mcp = api().mcp as { callTool: (serverId: string, toolName: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> };
    await mcp.callTool('s1', 'read', { a: 1 }, 500);
    assert.deepEqual(lastCall('mcp_call_tool').args, { serverId: 's1', toolName: 'read', args: { a: 1 }, timeoutMs: 500 });

    const localModels = api().localModels as { cancel: (requestId: string) => Promise<boolean> };
    assert.equal(await localModels.cancel('r1'), true);
    assert.deepEqual(lastCall('local_models_cancel').args, { requestId: 'r1' });

    const agentBridge = api().agentBridge as {
        detectClients: () => Promise<{ clients: Array<{ id: string }> }>;
        connectClient: (clientId: string) => Promise<{ ok: boolean; clientId: string }>;
    };
    const detected = await agentBridge.detectClients();
    assert.equal(detected.clients[0].id, 'antigravity');
    assert.deepEqual(lastCall('agent_clients_detect').args, {});
    const connected = await agentBridge.connectClient('antigravity');
    assert.equal(connected.ok, true);
    assert.deepEqual(lastCall('agent_client_connect').args, { clientId: 'antigravity' });
});

test('event subscriptions forward the payload and unlisten synchronously', async () => {
    const received: unknown[] = [];
    const unsubscribe = (api().onProviderChunk as (cb: (chunk: unknown) => void) => () => void)((chunk) => received.push(chunk));
    await flush();

    const eventId = eventIds.get('provider:chunk');
    assert.ok(eventId, 'listen registered the provider:chunk event');
    const listenCall = calls.find((call) => call.cmd === 'plugin:event|listen' && call.args.event === 'provider:chunk');
    assert.ok(listenCall);
    const handlerId = listenCall.args.handler as number;
    callbacks.get(handlerId)?.({ payload: { requestId: 'r1', type: 'text', delta: 'd' } });
    assert.deepEqual(received, [{ requestId: 'r1', type: 'text', delta: 'd' }]);

    unsubscribe();
    await flush();
    assert.ok(calls.some((call) => call.cmd === 'plugin:event|unlisten' && call.args.event === 'provider:chunk'));
});

test('repo setup starts with no arguments and its progress arrives as an event', async () => {
    const repo = api().repo as { setup: () => Promise<unknown>; onSetupProgress: (cb: (p: unknown) => void) => () => void };
    await repo.setup();
    assert.deepEqual(lastCall('repo_setup').args, {}, 'the model never passes a URL');

    const received: unknown[] = [];
    repo.onSetupProgress((progress) => received.push(progress));
    await flush();
    const listenCall = calls.find((call) => call.cmd === 'plugin:event|listen' && call.args.event === 'repo-setup:progress');
    assert.ok(listenCall, 'listen registered the repo-setup:progress event');
    callbacks.get(listenCall.args.handler as number)?.({ payload: { running: true, step: 'install' } });
    assert.deepEqual(received, [{ running: true, step: 'install' }]);
});

test('agentBridge readiness is announced after its listener registers', async () => {
    const requests: unknown[] = [];
    (api().agentBridge as { onRequest: (cb: (req: unknown) => void) => () => void }).onRequest((req) => requests.push(req));
    await flush();
    assert.ok(calls.some((call) => call.cmd === 'agent_bridge_ready'));
});

test('platform strings match Electron process.platform names', () => {
    assert.equal(bridge.platformForUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'win32');
    assert.equal(bridge.platformForUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'darwin');
    assert.equal(bridge.platformForUserAgent('Mozilla/5.0 (X11; Linux x86_64)'), 'linux');
});
