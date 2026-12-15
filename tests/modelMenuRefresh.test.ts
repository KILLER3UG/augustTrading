/**
 * modelMenuRefresh — offline tests for the explicit model refresh and the
 * model menu's honest status, plus the native agent-client commands:
 *   1. `planProviderRefresh`: an explicit refresh MERGES new cloud models
 *      after the curated ones (nothing manual is dropped or reordered); the
 *      quiet sweep leaves a curated cloud roster alone; local servers merge.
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
import { providerKindLabel, refreshStatusText } from '../src/components/shared/ModelMenu';
import { agentClientSetups } from '../src/components/settings/agentClientSetups';
import { clientCommand, isScriptClient } from '../src/services/infrastructure/agentBridgeService';

const cloud = { baseUrl: 'https://api.example-llm.com/v1', models: ['my-pinned-model', 'gpt-x'], selectedModel: 'my-pinned-model', modelContextWindows: {} };
const local = { baseUrl: 'http://localhost:11434/v1', models: ['llama-a'], selectedModel: 'llama-a', modelContextWindows: {} };

describe('explicit refresh merges without dropping manual picks', () => {
    it('appends newly discovered cloud models after the curated roster', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x', 'gpt-new', 'gpt-newer'] }, { mergeCloudModels: true });
        assert.equal(plan.freshCount, 2);
        const models = plan.updates?.models ?? [];
        assert.deepEqual(models, ['my-pinned-model', 'gpt-x', 'gpt-new', 'gpt-newer'], 'manual picks keep their place; new ids are appended');
        assert.ok(models.includes('gpt-new') && models.includes('gpt-newer'));
        assert.equal(plan.updates?.selectedModel, undefined, 'the selection is untouched');
    });

    it('the quiet sweep leaves a curated cloud roster alone but still counts what is new', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x', 'gpt-new'] });
        assert.equal(plan.updates, null);
        assert.equal(plan.freshCount, 1);
    });

    it('a local server always merges, and an unchanged catalog changes nothing', () => {
        assert.deepEqual(planProviderRefresh(local, { ids: ['llama-a', 'qwen-b'] }).updates?.models, ['llama-a', 'qwen-b']);
        assert.equal(planProviderRefresh(local, { ids: ['llama-a'] }, { mergeCloudModels: true }).updates, null);
    });

    it('context windows update even when the roster does not', () => {
        const plan = planProviderRefresh(cloud, { ids: ['gpt-x'], windows: { 'gpt-x': 128_000 } });
        assert.deepEqual(plan.updates, { modelContextWindows: { 'gpt-x': 128_000 } });
    });
});

describe('a click never inherits a weaker refresh', () => {
    it('joins only a running refresh that already does what it asks', () => {
        assert.equal(refreshCovers({}, {}), true, 'two quiet sweeps share one run');
        assert.equal(refreshCovers({}, { mergeCloudModels: true }), false, 'a click during the boot sweep queues');
        assert.equal(refreshCovers({ mergeCloudModels: true }, {}), true, 'a sweep during a click joins it');
        assert.equal(refreshCovers({ providerId: 'a', mergeCloudModels: true }, { mergeCloudModels: true }), false, 'one provider does not answer for all');
        assert.equal(refreshCovers({ mergeCloudModels: true }, { providerId: 'a', mergeCloudModels: true }), true);
    });
});

describe('the menu says what happened', () => {
    it('words each outcome honestly', () => {
        assert.equal(refreshStatusText({ successes: 1, failed: 0, freshCount: 3 }), 'Updated · +3 new');
        assert.equal(refreshStatusText({ successes: 2, failed: 0, freshCount: 0 }), 'Up to date');
        assert.equal(refreshStatusText({ successes: 0, failed: 1, freshCount: 0 }), 'Couldn’t reach provider — kept saved list');
        assert.equal(refreshStatusText('error'), 'Couldn’t reach provider — kept saved list');
        assert.equal(refreshStatusText(undefined), 'Up to date');
        assert.equal(refreshStatusText({ successes: 1, failed: 1, freshCount: 2 }), 'Updated · +2 new · 1 unreachable');
        assert.equal(refreshStatusText({ successes: 1, failed: 2, freshCount: 0 }), 'Up to date · 2 unreachable');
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
