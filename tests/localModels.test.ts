/**
 * O-161: local model servers. August finds LM Studio / Ollama from the ONE
 * preset list, filters embedding models out of the chat list, matches a server
 * to the provider already pointing at it, and only ever pulls a valid model
 * name (Electron main enforces the same charset and a local-only address).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}

const lm = await import('../src/services/providers/localModelServers');

test('the local presets are LM Studio and Ollama, keyless, on loopback', () => {
    const ids = lm.localServerPresets().map(p => p.id).sort();
    assert.deepEqual(ids, ['lmstudio', 'ollama']);
    for (const p of lm.localServerPresets()) assert.equal(p.requiresKey, false);
    assert.equal(lm.localServerPresets().find(p => p.id === 'lmstudio')?.baseUrl, 'http://127.0.0.1:1234/v1');
});

test('embedding models are not offered as chat models', () => {
    for (const id of ['text-embedding-nomic-embed-text-v1.5', 'nomic-embed-text:latest', 'bge-m3', 'all-minilm:l6-v2', 'mxbai-embed-large']) {
        assert.equal(lm.isChatModelId(id), false, id);
    }
    for (const id of ['qwen2.5:7b', 'llama3.1:8b', 'qwen/qwen3-8b', 'mistral-nemo-instruct-2407', 'deepseek-r1:14b']) {
        assert.equal(lm.isChatModelId(id), true, id);
    }
});

test('only an Ollama-shaped model name can be pulled', () => {
    for (const ok of ['qwen2.5:7b', 'llama3.1', 'hf.co/bartowski/Qwen2.5-7B-Instruct-GGUF:Q4_K_M']) assert.ok(lm.isPullableModelName(ok), ok);
    for (const bad of ['', ' ', '../etc', 'a b', 'x;rm -rf', '-flag', 'x'.repeat(201)]) assert.equal(lm.isPullableModelName(bad), false, bad);
});

test('pull progress reads as percent and gigabytes', () => {
    assert.equal(lm.describePullProgress({ status: 'pulling manifest' }), 'pulling manifest');
    assert.equal(lm.describePullProgress({ status: 'pulling 6a0746a1ec1a', total: 4_700_000_000, completed: 1_974_000_000 }), 'downloading 42% (2.0 / 4.7 GB)');
    assert.equal(lm.describePullProgress({ status: 'success' }), 'success');
});

test('a server is matched to the provider already pointing at it (localhost = 127.0.0.1)', () => {
    const configs = [
        { id: 'mine', baseUrl: 'http://localhost:1234/v1' },
        { id: 'cloud', baseUrl: 'https://api.example.com/v1' },
    ] as unknown as import('../src/types/provider').ProviderConfig[];
    assert.equal(lm.providerForServer(configs, 'http://127.0.0.1:1234/v1')?.id, 'mine');
    assert.equal(lm.providerForServer(configs, 'http://127.0.0.1:11434/v1'), undefined);
    assert.equal(lm.supportsPull(lm.localServerPresets().find(p => p.id === 'ollama')!), true);
    assert.equal(lm.supportsPull(lm.localServerPresets().find(p => p.id === 'lmstudio')!), false);
});

test('outside the desktop app a pull refuses cleanly instead of fetching', async () => {
    assert.equal(lm.canPullModels(), false);
    const r = await lm.pullModel('http://127.0.0.1:11434/v1', 'qwen2.5:7b', () => {});
    assert.equal(r.ok, false);
    assert.match(r.message ?? '', /desktop app/);
});

test('a typed address becomes a local base URL; anything off the machine or LAN is refused', () => {
    assert.equal(lm.normaliseLocalAddress('localhost:1235'), 'http://localhost:1235/v1');
    assert.equal(lm.normaliseLocalAddress('127.0.0.1:1235/v1/'), 'http://127.0.0.1:1235/v1');
    assert.equal(lm.normaliseLocalAddress('http://192.168.1.20:11434'), 'http://192.168.1.20:11434/v1');
    assert.equal(lm.normaliseLocalAddress('https://api.openai.com/v1'), null);
    assert.equal(lm.normaliseLocalAddress('example.com:1234'), null);
    assert.equal(lm.normaliseLocalAddress(''), null);
});

test('a server is looked for where the trader already pointed its provider', () => {
    const studio = lm.localServerPresets().find(p => p.id === 'lmstudio')!;
    const configs = [{ id: 'lmstudio', providerPreset: 'lmstudio', baseUrl: 'http://127.0.0.1:1235/v1' }] as unknown as import('../src/types/provider').ProviderConfig[];
    assert.equal(lm.serverAddressFor(studio, configs), 'http://127.0.0.1:1235/v1');
    assert.equal(lm.serverAddressFor(studio, []), 'http://127.0.0.1:1234/v1');
});
