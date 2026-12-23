/**
 * modelMenuRefresh — offline tests for the explicit model refresh and the
 * model menu's honest status, plus the native agent-client commands:
 *   1. `planProviderRefresh`: an explicit refresh makes the list MATCH the
 *      provider: new models are appended, gone ones leave, hand-typed ones
 *      stay; the quiet sweep removes nothing; a cut-off answer removes nothing.
 *   2. `refreshStatusText`: failure says the saved list was kept, never "Up
 *      to date"; `providerKindLabel` reads Local vs API from the base URL.
 *   3. `agentClientSetups`: a native `.exe` runs directly, a `.cjs` keeps node.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage: storageShim } = installStorageShim({ initial: [['last_active_user', 'model-refresh-test-user']], session: true });
installWindowShim({ localStorage: storageShim, animationFrame: true });
installDocumentShim();

import { planProviderRefresh, refreshCovers } from '../src/hooks/useModelCatalogRefresh';
import { providerKindLabel } from '../src/components/shared/ModelMenu';
import { refreshStatusText } from '../src/utils/modelRefreshStatus';
import { computeChatModelFallback, resolveChatModelSelection, seatConfig } from '../src/utils/providerUtils';
import { modelListUrls } from '../src/utils/modelListRequest';
import { discoverProviderModelCatalog } from '../src/services/infrastructure/ProviderConfigService';
import { PROVIDER_PRESETS } from '../src/services/providers/modelCatalogCore';
import type { ModelRefreshOutcome, ProviderConfig } from '../src/types/provider';
import { agentClientSetups } from '../src/components/settings/agentClientSetups';
import { clientCommand, isScriptClient } from '../src/services/infrastructure/agentBridgeService';

const typed = { inputTypes: { text: true, image: false } };
const cloud = {
    baseUrl: 'https://api.example-llm.com/v1', models: ['my-typed-model', 'gpt-old', 'gpt-x'], selectedModel: 'gpt-x',
    modelContextWindows: {}, modelOverrides: { 'my-typed-model': typed },
};
const local = { baseUrl: 'http://localhost:11434/v1', models: ['llama-a', 'llama-old'], selectedModel: 'llama-a', modelContextWindows: {} };
const CLICK = { matchProvider: true };

describe('a click on Refresh makes the list match the provider', () => {
    it('adds new cloud models, removes the ones that are gone, and keeps the order of the rest', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-new', 'gpt-x'] }, CLICK);
        assert.deepEqual(plan.updates?.models, ['my-typed-model', 'gpt-x', 'gpt-new']);
        assert.equal(plan.freshCount, 1);
        assert.deepEqual(plan.removed, ['gpt-old']);
        assert.equal(plan.updates?.selectedModel, undefined, 'the selection still exists, so it is untouched');
    });

    it('removes even when the provider added nothing', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x'] }, CLICK);
        assert.deepEqual(plan.updates?.models, ['my-typed-model', 'gpt-x']);
        assert.deepEqual(plan.removed, ['gpt-old']);
    });

    it('keeps a model typed by hand and says so, but not a preset default the provider dropped', () => {
        assert.deepEqual(planProviderRefresh(cloud, { ids: ['gpt-x'] }, CLICK).keptByHand, ['my-typed-model']);
        assert.deepEqual(planProviderRefresh(cloud, { ids: ['gpt-x', 'my-typed-model'] }, CLICK).keptByHand, [], 'a listed model needs no exception');

        const preset = PROVIDER_PRESETS.find(p => p.defaultModels.length > 0)!;
        const shipped = preset.defaultModels[0].id;
        const fromPreset = {
            ...cloud, providerPreset: preset.id, models: [shipped, 'gpt-x', 'gpt-paid'],
            modelOverrides: { [shipped]: typed, 'gpt-paid': { ...typed, isFree: false } },
        };
        assert.deepEqual(planProviderRefresh(fromPreset, { ids: ['gpt-x'] }, CLICK).removed, [shipped, 'gpt-paid']);
    });

    it('moves the selection when the selected model is gone', () => {
        const plan = planProviderRefresh({ ...cloud, selectedModel: 'gpt-old' }, { ids: ['gpt-x'] }, CLICK);
        assert.equal(plan.updates?.selectedModel, 'my-typed-model');
        // A preset that ships no models starts with nothing selected; storage then
        // fills in the first saved model, which may be the one that is leaving.
        const unset = planProviderRefresh({ ...local, models: ['a', 'b'], selectedModel: '' }, { ids: ['b'] }, CLICK);
        assert.deepEqual(unset.updates, { models: ['b'], selectedModel: 'b' });
    });

    it('removes from a local server too', () => {
        const plan = planProviderRefresh(local, { ids: ['llama-a', 'qwen-b'] }, CLICK);
        assert.deepEqual(plan.updates?.models, ['llama-a', 'qwen-b']);
        assert.deepEqual(plan.removed, ['llama-old']);
    });

    it('never removes on an answer that is only part of the list, or empty', () => {
        const cut = planProviderRefresh(cloud, { ids: ['gpt-new'], partial: true }, CLICK);
        assert.deepEqual(cut.updates?.models, ['my-typed-model', 'gpt-old', 'gpt-x', 'gpt-new']);
        assert.deepEqual(cut.removed, []);
        assert.equal(planProviderRefresh(cloud, { ids: [] }, CLICK).updates, null);
        assert.equal(planProviderRefresh(local, { ids: [] }, CLICK).updates, null);
    });

    it('the quiet sweep removes nothing: a curated cloud list is untouched, a local one only grows', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x', 'gpt-new'] });
        assert.equal(plan.updates, null);
        assert.equal(plan.freshCount, 1);
        assert.deepEqual(plan.removed, []);
        assert.deepEqual(planProviderRefresh(local, { ids: ['llama-a', 'qwen-b'] }).updates?.models, ['llama-a', 'qwen-b', 'llama-old']);
    });

    it('an unchanged catalog changes nothing, and context windows update on their own', () => {
        assert.equal(planProviderRefresh(local, { ids: ['llama-a', 'llama-old'] }, CLICK).updates, null);
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x'], windows: { 'gpt-x': 128_000 } });
        assert.deepEqual(plan.updates, { modelContextWindows: { 'gpt-x': 128_000 } });
    });
});

describe('the provider is asked for its whole list', () => {
    it('asks the two paged providers for a full page, and nobody else for anything new', () => {
        assert.deepEqual(modelListUrls('https://api.anthropic.com/v1', false, 'k'), [
            'https://api.anthropic.com/v1/models?limit=1000', 'https://api.anthropic.com/models?limit=1000']);
        assert.deepEqual(modelListUrls('https://generativelanguage.googleapis.com/v1beta', true, 'k'), [
            'https://generativelanguage.googleapis.com/v1beta/models?key=k&pageSize=1000']);
        assert.deepEqual(modelListUrls('https://api.example.com', false, 'k'), [
            'https://api.example.com/models', 'https://api.example.com/v1/models']);
        assert.deepEqual(modelListUrls('http://127.0.0.1:11434/v1', false, ''), [
            'http://127.0.0.1:11434/v1/models', 'http://127.0.0.1:11434/models', 'http://127.0.0.1:11434/api/tags']);
    });

    it('marks an answer that is one page of several', async () => {
        const host = window as unknown as { electronAPI?: unknown };
        const before = host.electronAPI;
        const ask = async (body: unknown): Promise<boolean> => {
            host.electronAPI = { isElectron: true, discoverModels: async () => ({ ok: true, status: 200, body: JSON.stringify(body) }) };
            return (await discoverProviderModelCatalog({ baseUrl: 'https://api.example-llm.com/v1', apiKey: 'k', apiFormat: 'chat_completions' })).partial;
        };
        try {
            assert.equal(await ask({ data: [{ id: 'a' }], has_more: true }), true);
            assert.equal(await ask({ models: [{ name: 'models/a' }], nextPageToken: 'x' }), true);
            assert.equal(await ask({ models: [{ name: 'a' }], next_page_token: 'x' }), true);
            assert.equal(await ask({ data: [{ id: 'a' }], pagination: { next_cursor: 'x' } }), true);
            assert.equal(await ask({ data: [{ id: 'a' }], hasMore: true }), true);
            assert.equal(await ask({ data: [{ id: 'a' }], links: { next: null }, next_page_token: '' }), false);
            assert.equal(await ask({ data: [{ id: 'a' }], has_more: false }), false);
            assert.equal(await ask({ data: [{ id: 'a' }] }), false);
            assert.equal(await ask([{ id: 'a' }]), false);
        } finally { host.electronAPI = before; }
    });
});

describe('a picked model that was removed', () => {
    const provider = (id: string, models: string[], selectedModel = models[0], isEnabled = true): ProviderConfig =>
        ({ id, name: id, apiKey: 'k', baseUrl: 'https://api.example-llm.com/v1', apiFormat: 'chat_completions', isEnabled, isBuiltIn: false, models, selectedModel });
    const all = [provider('first', ['f-1']), provider('mine', ['m-1', 'm-2'])];

    it('is never sent to: its own provider answers with a model it has, and the composer says so', () => {
        assert.equal(resolveChatModelSelection(all, 'mine::m-gone'), null);
        const fallback = computeChatModelFallback(all, 'mine::m-gone');
        assert.equal(`${fallback.provider?.id} ${fallback.provider?.selectedModel}`, 'mine m-1');
        assert.match(fallback.issue ?? '', /"m-gone" is no longer configured/);
        const stale = [all[0], provider('mine', ['m-1'], 'm-gone')];
        for (const pick of ['mine::m-gone', 'm-gone']) assert.equal(resolveChatModelSelection(stale, pick), null, 'not even while the provider still has it selected');
        assert.equal(computeChatModelFallback(stale, 'mine::m-gone').provider?.selectedModel, 'm-1');
        assert.equal(computeChatModelFallback([all[0], provider('mine', ['m-1'], 'm-1', false)], 'mine::m-gone').provider?.id, 'first', 'a provider that is off cannot answer');
    });

    it('a model that is still listed answers without a warning, picked with or without its provider', () => {
        for (const pick of ['mine::m-2', 'm-2']) {
            const fallback = computeChatModelFallback(all, pick);
            assert.equal(`${fallback.provider?.id} ${fallback.provider?.selectedModel} ${fallback.issue}`, 'mine m-2 null', pick);
        }
        assert.equal(resolveChatModelSelection([provider('mine', [], 'only')], 'mine::only')?.selectedModel, 'only', 'a provider with no list is taken at its word');
    });

    it('a bot or a panel seat is never sent to it either', () => {
        assert.equal(seatConfig(all, 'mine', 'm-2')?.selectedModel, 'm-2');
        assert.equal(seatConfig(all, 'mine', 'm-gone'), null);
        assert.equal(seatConfig(all, 'nobody', 'm-2'), null);
    });
});

describe('a click never inherits a weaker refresh', () => {
    it('joins only a running refresh that already does what it asks', () => {
        assert.equal(refreshCovers({}, {}), true, 'two quiet sweeps share one run');
        assert.equal(refreshCovers({}, { matchProvider: true }), false, 'a click during the boot sweep queues');
        assert.equal(refreshCovers({ matchProvider: true }, {}), true, 'a sweep during a click joins it');
        assert.equal(refreshCovers({ providerId: 'a', matchProvider: true }, { matchProvider: true }), false, 'one provider does not answer for all');
        assert.equal(refreshCovers({ matchProvider: true }, { providerId: 'a', matchProvider: true }), true);
    });
});

describe('the menu says what happened', () => {
    it('words each outcome honestly', () => {
        const said = (o: Partial<ModelRefreshOutcome>): string =>
            refreshStatusText({ successes: 1, failed: 0, freshCount: 0, removed: [], keptByHand: [], cutOff: 0, ...o });
        assert.equal(said({ freshCount: 3 }), 'Updated · +3 new');
        assert.equal(said({ successes: 2 }), 'Up to date');
        assert.equal(said({ successes: 0, failed: 1 }), 'Couldn’t reach provider — kept saved list');
        assert.equal(refreshStatusText('error'), 'Couldn’t reach provider — kept saved list');
        assert.equal(refreshStatusText(undefined), 'Up to date');
        assert.equal(said({ failed: 1, freshCount: 2 }), 'Updated · +2 new · 1 unreachable');
        assert.equal(said({ failed: 2 }), 'Up to date · 2 unreachable');
        assert.equal(said({ removed: ['gpt-old'] }), 'Updated · 1 removed (gpt-old)');
        assert.equal(said({ freshCount: 1, removed: ['a', 'b', 'c', 'd'] }), 'Updated · +1 new · 4 removed');
        assert.equal(said({ keptByHand: ['mine'] }), 'Up to date · kept 1 you set up yourself');
        assert.equal(said({ freshCount: 1, cutOff: 1 }), 'Updated · +1 new · 1 list incomplete, nothing removed from it');
    });

    it('labels a provider Local or API from its base URL', () => {
        assert.equal(providerKindLabel({ baseUrl: 'http://localhost:1234/v1' }), 'Local');
        assert.equal(providerKindLabel({ baseUrl: 'http://127.0.0.1:11434' }), 'Local');
        assert.equal(providerKindLabel({ baseUrl: 'https://api.example-llm.com/v1' }), 'API');
    });
});

describe('agent client commands: native vs Node', () => {
    it('runs a native binary directly and keeps node only for .cjs', () => {
        assert.equal(isScriptClient('C:\\a\\august-mcp.cjs'), true);
        assert.equal(isScriptClient('C:\\a\\august-mcp.exe'), false);
        assert.equal(clientCommand('C:\\a\\b c\\august-mcp.exe'), '"C:/a/b c/august-mcp.exe"');
        assert.equal(clientCommand('C:\\a\\august-mcp.cjs'), 'node "C:/a/august-mcp.cjs"');
    });

    it('every client line follows the binary kind', () => {
        const native = agentClientSetups({ mcpPath: 'C:\\App Data\\agent\\august-mcp.exe', cliPath: 'C:\\App Data\\agent\\august-cli.exe' });
        const line = (setups: ReturnType<typeof agentClientSetups>, id: string): string => setups.find(s => s.id === id)!.rows[0].value;
        const exe = '"C:/App Data/agent/august-mcp.exe"';
        assert.equal(line(native, 'claude'), `claude mcp add august -- ${exe}`);
        assert.equal(line(native, 'codex'), `codex mcp add august -- ${exe}`);
        assert.equal(line(native, 'gemini'), `gemini mcp add august ${exe}`);
        assert.deepEqual(JSON.parse(line(native, 'lmstudio')).mcpServers.august, { command: 'C:\\App Data\\agent\\august-mcp.exe', args: [] });
        assert.deepEqual(JSON.parse(line(native, 'antigravity')).mcpServers.august, { command: 'C:\\App Data\\agent\\august-mcp.exe', args: [] });
        assert.equal(line(native, 'shell'), '"C:/App Data/agent/august-cli.exe" status');
        for (const setup of native) for (const row of setup.rows) assert.doesNotMatch(row.value, /^node |"node"/, `${setup.id}/${row.key}`);

        const script = agentClientSetups({ mcpPath: 'C:\\x\\august-mcp.cjs', cliPath: 'C:\\x\\august-cli.cjs' });
        assert.equal(line(script, 'claude'), 'claude mcp add august -- node "C:/x/august-mcp.cjs"');
        assert.deepEqual(JSON.parse(line(script, 'lmstudio')).mcpServers.august, { command: 'node', args: ['C:\\x\\august-mcp.cjs'] });
        assert.equal(line(script, 'shell'), 'node "C:/x/august-cli.cjs" status');
    });
});
