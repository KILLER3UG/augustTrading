/**
 * privateNotes — a private note (one flagged `sensitive`) and a deleted note
 * stay out of every list that hands notes over in bulk: what an outside agent
 * can read, and what August's own AI is given without asking. An ordinary note
 * is still listed, so a list that hides everything does not pass.
 */

import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage });

import { handleAgentRequest, startAgentBridge } from '../src/services/infrastructure/agentBridgeService';
import { initMemoryFiles } from '../src/services/learning/notebook/loadNotebook';
import { writeModelNote } from '../src/services/learning/notebook/modelNotes';
import { buildNotebookMapMarkdown, getMemoryFilesIndex } from '../src/services/learning/notebook/notebookMap';
import { getMemoryFiles } from '../src/services/learning/notebook/notebookState';
import { buildNotebookTopicsIndex } from '../src/services/learning/memoryTopics';
import { forgetProfileMemory, rememberProfileMemory } from '../src/services/learning/facts/writeFacts';

const HIDDEN = /zqx/i;
const ORDINARY = /likes-retests/;

const ask = async (name: string, args: Record<string, unknown> = {}): Promise<string> =>
    JSON.stringify(await handleAgentRequest({ id: name, method: 'tools.call', params: { name, arguments: args }, agent: 'test', scope: 'read' }));

describe('private and deleted notes stay out of bulk lists', () => {
    before(async () => {
        localStorage.setItem('harness_settings_v1', JSON.stringify({ sensitiveMemoryEnabled: true }));
        await initMemoryFiles('default');
        rememberProfileMemory({ slug: 'zqx-private', kind: 'user', description: 'zqx words', body: 'zqx body about BTC', sensitive: true });
        rememberProfileMemory({ slug: 'zqx-deleted', kind: 'user', description: 'zqx gone', body: 'zqx deleted body' });
        rememberProfileMemory({ slug: 'likes-retests', kind: 'user', description: 'likes retests', body: 'Prefers a retest entry' });
        const saved = (): string[] => getMemoryFiles().files.filter(f => /zqx|likes-retests/.test(f.name)).map(f => f.name);
        for (let i = 0; i < 120 && saved().length < 3; i += 1) await new Promise(res => setTimeout(res, 10)); // the writes are queued
        assert.equal(saved().length, 3, 'all three notes are saved, so a list that lacks one is hiding it');
        forgetProfileMemory('zqx-deleted');
        await new Promise(res => setTimeout(res, 80));
        startAgentBridge(() => []);
        // No market data here, and its tools wait between tries. Every wait is
        // scaled down so their order and time limits still hold without stalling tests.
        globalThis.fetch = async () => new Response('{}', { status: 404 });
        const wait = globalThis.setTimeout;
        globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: []) => wait(fn, Math.floor(ms / 100), ...rest)) as typeof setTimeout;
    });

    it('the notebook map an agent reads lists the ordinary note only', async () => {
        const text = await ask('get_notebook_map');
        assert.match(text, ORDINARY);
        assert.doesNotMatch(text, HIDDEN);
    });

    it("so does everything August's own AI gets without asking", () => {
        const { files, folders } = getMemoryFiles();
        const given = { map: buildNotebookMapMarkdown(), review: getMemoryFilesIndex() };
        for (const [name, text] of Object.entries(given)) assert.match(text, ORDINARY, name);
        const all = { ...given, topics: buildNotebookTopicsIndex(files, folders, 100), indexFile: files.find(f => f.name === 'index.md')?.content ?? '' };
        for (const [name, text] of Object.entries(all)) assert.doesNotMatch(text, HIDDEN, name);
    });

    it('no read-only tool names one, whatever it is asked', async () => {
        const list = await handleAgentRequest({ id: 'list', method: 'tools.list', params: {}, agent: 'test', scope: 'read' });
        assert.ok(list.ok);
        const { tools } = list.result as { tools: Array<{ name: string; parameters: { properties?: Record<string, { type?: string; enum?: unknown[] }> } }> };
        assert.ok(tools.length > 50, `${tools.length} tools`);
        // Every free-text field of every tool gets a word that finds the notes, so a
        // tool that searches by `topic` or `name` is really asked, not just refused.
        const asking = (word: string) => (tool: typeof tools[number]) => ({
            n: tool.name,
            args: Object.fromEntries(Object.entries(tool.parameters.properties ?? {})
                .filter(([, p]) => p.type === 'string' && !p.enum)
                .map(([key]) => [key, key === 'symbol' ? 'BTCUSDT' : word])),
        });
        const calls = ['private', 'deleted', 'BTC retest'].flatMap(word => tools.map(asking(word)));
        const answers = await Promise.all(calls.map(async ({ n, args }) => ({ n, text: await ask(n, args) })));
        assert.ok(answers.some(a => a.n === 'recall' && ORDINARY.test(a.text)), 'recall was really asked');
        assert.ok(answers.some(a => ORDINARY.test(a.text)), 'the notes are within reach of these tools');
        assert.deepEqual(answers.filter(a => HIDDEN.test(a.text)).map(a => a.n), []);
    });

    it('a new note never lands inside a private or deleted one', async () => {
        for (const name of ['private', 'deleted']) {
            const saved = await writeModelNote({ decision: 'append', folder: 'facts', fileName: name, content: `new ${name} lesson` }, 'default');
            assert.equal(saved.name, `${name}.md`);
        }
    });

    it('the idle memory review and the mid-chat changes list skip them', async () => {
        const { readFile } = await import('node:fs/promises');
        for (const file of ['src/services/learning/memoryUpkeep.ts', 'src/components/trade/chatPanel/useSeatPrompt.ts']) {
            const lines = (await readFile(file, 'utf8')).split('\n').filter(l => l.includes('listProfileMemories('));
            assert.ok(lines.length > 0, file);
            for (const line of lines) assert.match(line, /!e\.sensitive/, `${file}: ${line.trim()}`);
        }
    });
});
