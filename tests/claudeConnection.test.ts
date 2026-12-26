import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicConversation } from '../shared/anthropicMessages.cjs';
import {
    anthropicThinkingFields,
    canForceToolCall,
    claudeModelTraits,
    claudeOutputCeiling,
    dropUnsupportedClaudeParams,
} from '../shared/claudeRequestPolicy.cjs';
import { geminiThinkingParams } from '../shared/providerRequestPolicy.cjs';
import { runDeskToolLoop } from '../src/services/analysis/DeskToolsService';
import { sendChatTurn, streamChatRequest, testConnection, type ChatMessage } from '../src/services/providers/GenericProviderService';
import type { ProviderConfig } from '../src/types/provider';
import parityCases from './fixtures/anthropicConversation.json';

const claude = {
    id: 'claude', name: 'Claude', baseUrl: 'https://api.anthropic.test/v1', apiKey: 'k',
    apiFormat: 'messages', selectedModel: 'claude-opus-5-6',
} as unknown as ProviderConfig;

const quoteTool = {
    type: 'function' as const,
    function: { name: 'get_quote', description: 'Quote', parameters: { type: 'object', properties: {} } },
};

type Block = Record<string, unknown>;
type Body = Block & { max_tokens: number; tools: Block[]; messages: Array<{ role: string; content: Block[] }> };

const realFetch = globalThis.fetch;
const realWindow = (globalThis as { window?: unknown }).window;

/** Answers each request with the next body and keeps what was sent. */
const stubAnthropic = (...answers: unknown[]): Body[] => {
    const sent: Body[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        // The desk warms its price feeds alongside; only the model call counts.
        if (!String(url).startsWith(claude.baseUrl)) throw new Error('offline');
        sent.push(JSON.parse(String(init?.body)) as Body);
        return new Response(JSON.stringify(answers[Math.min(sent.length, answers.length) - 1]), { status: 200 });
    }) as typeof fetch;
    return sent;
};

const toolAnswer = (name: string, input: unknown) => ({
    content: [
        { type: 'thinking', thinking: 'need data', signature: 's' },
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'toolu_1', name, input },
    ],
    stop_reason: 'tool_use',
});
const textAnswer = (text: string) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });

afterEach(() => {
    globalThis.fetch = realFetch;
    (globalThis as { window?: unknown }).window = realWindow;
});

describe('Claude settings by model', () => {
    const models: Array<[string, string | null, boolean]> = [
        ['claude-opus-5-6', 'adaptive', true],
        ['anthropic/claude-sonnet-5.6', 'adaptive', true],
        ['us.anthropic.claude-opus-4-7-v1:0', 'adaptive', true],
        ['claude-haiku-5-5', 'adaptive', true],
        ['claude-fable-5-2', 'adaptive', true],
        ['claude-sonnet-4-6', 'adaptive', false],
        ['claude-sonnet-4-20250514', 'budget', false],
        ['claude-haiku-4-5-20251001', 'budget', false],
        ['claude-3-7-sonnet-latest', 'budget', false],
        ['claude-3-5-haiku-latest', null, false],
        ['gpt-5', null, false],
    ];
    for (const [id, thinking, rejectsSampling] of models) {
        it(`${id}: ${thinking ?? 'no'} thinking`, () => {
            assert.deepEqual(claudeModelTraits(id), { thinking, rejectsSampling });
        });
    }

    it('never sends a current model a budget or a temperature', () => {
        for (const reasoningEffort of ['auto', 'off', 'low', 'medium', 'high', 'max']) {
            for (const jsonMode of [false, true]) {
                const fields = anthropicThinkingFields({ modelId: 'claude-sonnet-5-6', maxTokens: 8192, temperature: 0.2, reasoningEffort, jsonMode });
                assert.equal(fields.temperature, undefined);
                assert.doesNotMatch(JSON.stringify(fields), /budget_tokens/);
            }
        }
        const high = anthropicThinkingFields({ modelId: 'claude-sonnet-5-6', maxTokens: 8192, reasoningEffort: 'high' });
        assert.deepEqual(high, { temperature: undefined, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } });
        assert.deepEqual(anthropicThinkingFields({ modelId: 'claude-sonnet-5-6', reasoningEffort: 'off' }), { temperature: undefined, thinking: undefined, output_config: { effort: 'low' } });
    });

    it('keeps the budget block for older models, except when answering a tool call', () => {
        const older = { modelId: 'claude-opus-4-5', maxTokens: 8192, temperature: 0.3 };
        assert.deepEqual(anthropicThinkingFields(older).thinking, { type: 'enabled', budget_tokens: 2867 });
        assert.deepEqual(anthropicThinkingFields({ ...older, toolContinuation: true }), { temperature: 0.3, thinking: undefined, output_config: undefined });
    });

    it('gives a current model room to think and leaves the others alone', () => {
        assert.equal(claudeOutputCeiling('claude-opus-5-6', undefined, 64, 'off'), 4096);
        assert.equal(claudeOutputCeiling('claude-opus-5-6', undefined, 2048, 'max'), 32000);
        assert.equal(claudeOutputCeiling('claude-opus-5-6', undefined, 50_000, 'low'), 50_000);
        assert.equal(claudeOutputCeiling('claude-haiku-4-5', undefined, 64, 'high'), 64);
    });

    it('cleans an OpenAI-shaped body for a gateway that serves current Claude', () => {
        const body: Record<string, unknown> = { model: 'anthropic/claude-opus-5.6', temperature: 0.7, tool_choice: 'required' };
        dropUnsupportedClaudeParams(body);
        assert.deepEqual(body, { model: 'anthropic/claude-opus-5.6', tool_choice: 'auto' });
        const other: Record<string, unknown> = { model: 'gpt-5', temperature: 0.7, tool_choice: 'required' };
        dropUnsupportedClaudeParams(other);
        assert.deepEqual(other, { model: 'gpt-5', temperature: 0.7, tool_choice: 'required' });
        assert.equal(canForceToolCall('kimi-k2', undefined, undefined), true);
        assert.equal(canForceToolCall('kimi-k2', undefined, true), false);
    });
});

describe('Gemini settings', () => {
    it('fit the thinking budget inside the output limit', () => {
        assert.deepEqual(geminiThinkingParams(false, 'gemini-3-pro', 'high', 4096), { includeThoughts: true, thinkingBudget: 4095 });
        assert.equal(geminiThinkingParams(false, 'gemini-3-pro', 'high', 1024), undefined);
    });
});

describe('Anthropic conversation shape', () => {
    // crates/august-core/src/anthropic_messages.rs answers the same file.
    for (const { name, input, expected } of parityCases) {
        it(name, () => {
            assert.deepEqual(anthropicConversation(structuredClone(input)), expected);
        });
    }
});

describe('Claude on the wire', () => {
    it('sends tools natively and reads the calls back', async () => {
        const sent = stubAnthropic(toolAnswer('get_quote', { symbol: 'BTC' }));
        const turn = await sendChatTurn(claude, [{ role: 'system', content: 'desk' }, { role: 'user', content: 'Read BTC' }], {
            tools: [quoteTool], toolChoice: 'required', reasoningEffort: 'high', maxTokens: 2048,
        });
        const { messages: _messages, system: _system, ...settings } = sent[0];
        assert.deepEqual(settings, {
            model: 'claude-opus-5-6',
            max_tokens: 16384,
            thinking: { type: 'adaptive', display: 'summarized' },
            output_config: { effort: 'high' },
            tool_choice: { type: 'auto' },
            tools: [{ name: 'get_quote', description: 'Quote', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } }],
        });
        assert.deepEqual(turn.toolCalls, [{ id: 'toolu_1', name: 'get_quote', arguments: { symbol: 'BTC' } }]);
        assert.equal(turn.assistantMessage?.tool_calls?.[0].id, 'toolu_1');
        assert.equal(turn.truncated, false);
    });

    it('keeps the trader\'s own output limit', async () => {
        const sent = stubAnthropic(textAnswer('hi'));
        const limited = { ...claude, modelOverrides: { 'claude-opus-5-6': { maxOutputTokens: 3000 } } } as unknown as ProviderConfig;
        await sendChatTurn(limited, [{ role: 'user', content: 'hi' }], { reasoningEffort: 'max' });
        assert.equal(sent[0].max_tokens, 3000);
    });

    it('delivers tool calls when the browser cannot open a live stream', async () => {
        stubAnthropic(toolAnswer('get_quote', {}));
        const delivered: unknown[] = [];
        const text: string[] = [];
        for await (const delta of streamChatRequest(claude, [{ role: 'user', content: 'x' }], { tools: [quoteTool], onStreamToolCalls: calls => delivered.push(...calls) })) text.push(delta);
        assert.equal(text.join(''), 'Checking.');
        assert.deepEqual(delivered, [{ id: 'toolu_1', name: 'get_quote', arguments: {} }]);
    });

    it('gives the connection test room for the model to think', async () => {
        const sent = stubAnthropic(textAnswer('OK'));
        assert.equal((await testConnection(claude)).success, true);
        assert.ok(sent[0].max_tokens >= 4096);
        assert.equal('temperature' in sent[0], false);
    });

    it('runs a desk tool round natively and pairs the result with its call', async () => {
        (globalThis as { window?: unknown }).window = { setTimeout, clearTimeout, location: { hostname: 'app.test' } };
        const sent = stubAnthropic(toolAnswer('not_a_real_tool', { a: 1 }), textAnswer('BTC looks heavy.'));
        const messages: ChatMessage[] = [{ role: 'system', content: 'desk' }, { role: 'user', content: 'Read BTC' }];
        const result = await runDeskToolLoop({ config: claude, messages, sendTurn: sendChatTurn, options: { maxTokens: 2048 }, allowedTools: 'all', memoryEnabled: false });
        assert.match(result.finalText, /BTC looks heavy\./);
        assert.ok(sent[0].tools.length > 5);
        const [call, reply] = sent[1].messages.slice(-2);
        assert.deepEqual(call.content.find(b => b.type === 'tool_use'), { type: 'tool_use', id: 'toolu_1', name: 'not_a_real_tool', input: { a: 1 } });
        assert.equal(reply.role, 'user');
        assert.deepEqual([reply.content[0].type, reply.content[0].tool_use_id], ['tool_result', 'toolu_1']);
    });
});
