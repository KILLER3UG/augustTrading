/** The parts of sending a chat message: who answers, what the message holds, and how an answer ends. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageRole, type ImageMetadata, type Message } from '../src/types';
import type { ProviderConfig } from '../src/types/provider';
import { pickAnswerer } from '../src/hooks/analysisPipeline/answerer';
import { emptyAnswerRow, finishedRow, withStreamedText } from '../src/hooks/analysisPipeline/answerRow';
import { reusableMarketData, type DeskContext } from '../src/hooks/analysisPipeline/deskContext';
import { endUnfinishedAnswer } from '../src/hooks/analysisPipeline/runOutcome';
import { buildUserMessage } from '../src/hooks/analysisPipeline/userMessage';
import type { HybridDataPacket } from '../src/services/analysis/hybridPacket/types';

const provider = (id: string, models: string[]): ProviderConfig => ({
    id, name: id, apiKey: 'k', baseUrl: 'https://example.com/v1', apiFormat: 'chat_completions',
    isEnabled: true, isBuiltIn: false, models, selectedModel: models[0],
});
const first = provider('p1', ['m1', 'm2']);
const second = provider('p2', ['m1', 'm3']);
const configs = [first, second];
const firstReady = { config: first, model: 'm1' };
const bot = { id: 'b', name: 'Bo', providerId: 'p2', modelId: 'm3', systemPrompt: 'You are Bo.' };
const context: DeskContext = { extraContext: '', memoryRecipe: { id: 'scan', chars: 0, blocks: [] } };
const answerer = { config: first, model: 'm1', bot: null };

test('the bot answers in its own chat, else the chosen model, else the first ready provider', () => {
    const who = (...args: Parameters<typeof pickAnswerer>): string => {
        const { config, model, bot: asBot } = pickAnswerer(...args);
        assert.equal(config.selectedModel, model);
        return `${config.id}/${model}${asBot ? ' as bot' : ''}`;
    };
    assert.equal(who(configs, 'p1::m2', bot, firstReady), 'p2/m3 as bot');
    assert.equal(who(configs, 'p2::m1', null, firstReady), 'p2/m1');
    assert.equal(who([first], 'p1::m2', bot, firstReady), 'p1/m2', 'a bot whose provider is gone does not answer');
    assert.equal(who(configs, 'gone::m9', null, firstReady), 'p1/m1');
});

test('a follow-up keeps the chart text of its source, and each text only once', () => {
    const chart: ImageMetadata = { file: new File([], 'a.png'), dataURL: 'data:a', isLoading: false, fullAnalysisText: 'A' };
    const source = { ...buildUserMessage('chart?', [chart, chart]), id: 'source' };
    assert.deepEqual(source.ocrCache, { texts: ['A'] });
    assert.deepEqual(buildUserMessage('and now?', [], source).ocrCache, { texts: ['A'] });
    assert.equal(buildUserMessage('hi', []).ocrCache, undefined);
});

test('market data is used again only for the same coin and for a minute', () => {
    const packet = (ageMs: number) => ({ symbol: 'BTCUSDT', dataTimestamp: new Date(Date.now() - ageMs).toISOString() }) as HybridDataPacket;
    assert.ok(reusableMarketData(packet(1_000), 'BTCUSDT'));
    assert.equal(reusableMarketData(packet(1_000), 'ETHUSDT'), null);
    assert.equal(reusableMarketData(packet(61_000), 'BTCUSDT'), null);
});

test('a stopped answer keeps its text, and an empty one is removed', () => {
    const question: Message = { id: 'q', role: MessageRole.USER, text: 'hi', createdAt: '' };
    const empty = emptyAnswerRow('a', answerer);
    const partial = withStreamedText(empty, answerer, 'Half an', 'hm');
    assert.deepEqual(endUnfinishedAnswer([question, empty], 'a', true), [question]);
    const [, ended] = endUnfinishedAnswer([question, partial], 'a', true);
    assert.deepEqual([ended.text, ended.isStreaming, ended.interrupted], ['Half an', false, true]);
});

test('marks for other bots are not shown in the finished answer', () => {
    const raw = 'Long. [[dm:@Zed]] check BTC';
    const row = finishedRow(emptyAnswerRow('a', answerer), answerer, { text: raw, raw, thinking: '', turn: null }, 0, context);
    assert.deepEqual([row.text, row.isStreaming, row.thoughtProcesses], ['Long.', false, undefined]);
});
