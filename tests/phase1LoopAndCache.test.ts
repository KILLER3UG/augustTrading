import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    ANTHROPIC_EXPLICIT_CACHE,
    NO_EXPLICIT_CACHE,
    QWEN_EXPLICIT_CACHE,
    applyAnthropicCacheBreakpoints,
    applyGatewayChatCompletionsCache,
    resolveCacheTargets,
} from '../src/services/providers/cachePolicyCore';
import {
    hasFrozenSystemPrompt,
    prepareStableSystemPrompt,
    resetStableSystemPrompt,
} from '../src/services/trade/systemPrefixCore';
import { createRunCoordinator } from '../src/services/trade/runCoordinator';
import {
    TERMINAL_DECISION_TOOLS,
    buildInvalidJsonToolResult,
    buildLastStepToolRejection,
    classifyStepRecovery,
    filterToolsForLastStep,
    invalidToolCallRawJson,
} from '../src/services/analysis/deskTools/stepRecoveryCore';
import { createBrowserSseParser } from '../src/services/providers/GenericProviderService';

describe('Phase 1 — cachePolicyCore', () => {
    it('routes Anthropic, Qwen, and Gemini to the right explicit cache targets', () => {
        assert.deepEqual(resolveCacheTargets({ apiFormat: 'messages', modelId: 'claude-sonnet-4-5' }), ANTHROPIC_EXPLICIT_CACHE);
        assert.deepEqual(resolveCacheTargets({ apiFormat: 'chat_completions', modelId: 'anthropic/claude-3.7-sonnet' }), ANTHROPIC_EXPLICIT_CACHE);
        assert.deepEqual(resolveCacheTargets({ apiFormat: 'chat_completions', modelId: 'qwen/qwen3-coder' }), QWEN_EXPLICIT_CACHE);
        assert.deepEqual(resolveCacheTargets({ apiFormat: 'google', modelId: 'gemini-2.5-pro' }), NO_EXPLICIT_CACHE);
        assert.deepEqual(resolveCacheTargets({ apiFormat: 'chat_completions', modelId: 'google/gemini-2.5-flash' }), NO_EXPLICIT_CACHE);
    });

    it('marks last tool, system block, and trailing message without exceeding 4 breakpoints', () => {
        const body = {
            tools: [{ name: 't1' }, { name: 't2' }],
            system: [{ type: 'text', text: 'base' }, { type: 'text', text: 'skills' }],
            messages: [
                { role: 'user', content: 'first' },
                { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
            ],
        };
        const out = applyAnthropicCacheBreakpoints(body, ANTHROPIC_EXPLICIT_CACHE);
        const tools = out.tools as Array<{ cache_control?: unknown }>;
        const sys = out.system as Array<{ cache_control?: unknown }>;
        const msgs = out.messages as Array<{ content: Array<{ cache_control?: unknown }> }>;
        assert.equal(tools[0].cache_control, undefined);
        assert.deepEqual(tools[1].cache_control, { type: 'ephemeral' });
        assert.deepEqual(sys[0].cache_control, { type: 'ephemeral' });
        assert.deepEqual(sys[1].cache_control, { type: 'ephemeral' });
        assert.deepEqual(msgs[1].content[0].cache_control, { type: 'ephemeral' });
    });

    it('applies gateway chat_completions cache only for eligible targets', () => {
        const msgs = [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'hi' },
        ];
        const untouched = applyGatewayChatCompletionsCache(msgs, NO_EXPLICIT_CACHE);
        assert.equal(untouched, msgs);
        const cached = applyGatewayChatCompletionsCache(msgs, QWEN_EXPLICIT_CACHE);
        assert.ok(Array.isArray(cached[0].content));
        assert.ok(Array.isArray(cached[1].content));
    });
});

describe('Phase 1 — systemPrefixCore', () => {
    it('freezes turn 1 system prompt and emits compact <system-update> deltas on turn 2+', () => {
        resetStableSystemPrompt('sess-1');
        const t1 = prepareStableSystemPrompt('sess-1', 'BASE', [
            { key: 'skills', content: 'skill A' },
            { key: 'memory', content: 'mem 1' },
        ]);
        assert.equal(t1.delta, null);
        assert.ok(hasFrozenSystemPrompt('sess-1'));

        const t2 = prepareStableSystemPrompt('sess-1', 'BASE', [
            { key: 'skills', content: 'skill A' },
            { key: 'memory', content: 'mem 1' },
        ]);
        assert.equal(t2.system, t1.system);
        assert.equal(t2.delta, null);

        const t3 = prepareStableSystemPrompt('sess-1', 'BASE', [
            { key: 'skills', content: 'skill A + B' },
            { key: 'memory', content: 'mem 1' },
        ]);
        assert.equal(t3.system, t1.system);
        assert.deepEqual(t3.changedKeys, ['skills']);
        assert.ok(t3.delta?.includes('<system-update>'));
        assert.ok(t3.delta?.includes('skill A + B'));
        resetStableSystemPrompt('sess-1');
    });
});

describe('Phase 1 — runCoordinator', () => {
    it('coalesces wakes during an active drain with input subsuming steer', async () => {
        const scopes: string[] = [];
        let firstGate!: () => void;
        const firstReady = new Promise<void>(r => { firstGate = r; });
        let calls = 0;

        const coord = createRunCoordinator<string>({
            drain: async ({ scope }) => {
                calls += 1;
                scopes.push(scope);
                if (calls === 1) await firstReady;
            },
        });

        const runP = coord.run('s1');
        await new Promise(r => setTimeout(r, 5));
        coord.wake('s1', 'steer');
        coord.wake('s1', 'input');
        coord.wake('s1', 'steer');
        firstGate();
        await runP;
        await coord.awaitIdle('s1');
        assert.deepEqual(scopes, ['input', 'input']);
    });
});

describe('Phase 1 — stepRecoveryCore', () => {
    it('detects malformed native JSON args and filters lastStep tools to terminal decisions', () => {
        const badCall = { id: 'c1', name: 'get_indicators', arguments: { _unparsed: '{"symbol":' } };
        assert.equal(invalidToolCallRawJson(badCall), '{"symbol":');
        const receipt = buildInvalidJsonToolResult(badCall, '{"symbol":');
        assert.equal(receipt.ok, false);
        assert.ok(receipt.content.includes('Invalid tool arguments'));

        const filtered = filterToolsForLastStep([
            { type: 'function', function: { name: 'get_indicators', description: '', parameters: { type: 'object', properties: {} } } },
            { type: 'function', function: { name: 'emit_signal', description: '', parameters: { type: 'object', properties: {} } } },
        ]);
        assert.equal(filtered?.length, 1);
        assert.equal(filtered?.[0].function.name, 'emit_signal');
        assert.ok(TERMINAL_DECISION_TOOLS.has('present_trade'));
        assert.equal(buildLastStepToolRejection(badCall).ok, false);

        assert.equal(classifyStepRecovery({ status: 413, message: 'Payload Too Large' }), 'trim_media');
        assert.equal(classifyStepRecovery(new Error('invalid thinking signature required')), 'require_signature');
        assert.equal(classifyStepRecovery(new Error('context_length_exceeded')), 'overflow');
        assert.equal(classifyStepRecovery(new Error('network blip')), 'none');
    });
});

describe('Phase 1 — mid-stream tool call readiness (pre-warm)', () => {
    it('emits Anthropic tool_use on content_block_stop before stream ends', () => {
        const parser = createBrowserSseParser('messages');
        const b1 = parser.push(
            'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"get_market_packet"}}\n\n'
            + 'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"symbol\\":\\"BTCUSDT\\"}"}}\n\n'
            + 'data: {"type":"content_block_stop","index":1}\n\n',
        );
        assert.equal(b1.readyToolCalls?.length, 1);
        assert.equal(b1.readyToolCalls?.[0]?.name, 'get_market_packet');
        assert.deepEqual(b1.readyToolCalls?.[0]?.arguments, { symbol: 'BTCUSDT' });
    });

    it('emits OpenAI chat_completions tool call as soon as the next tool index begins', () => {
        const parser = createBrowserSseParser('chat_completions');
        const b1 = parser.push(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_klines","arguments":"{\\"symbol\\":\\"ETHUSDT\\"}"}}]}}]}\n\n',
        );
        assert.equal(b1.readyToolCalls, undefined);
        const b2 = parser.push(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c2","function":{"name":"get_derivatives","arguments":"{\\"symbol\\":\\"ETHUSDT\\"}"}}]}}]}\n\n',
        );
        assert.equal(b2.readyToolCalls?.length, 1);
        assert.equal(b2.readyToolCalls?.[0]?.id, 'c1');
        assert.equal(b2.readyToolCalls?.[0]?.name, 'get_klines');
        assert.deepEqual(b2.readyToolCalls?.[0]?.arguments, { symbol: 'ETHUSDT' });
    });

    it('emits OpenAI responses function_call on function_call_arguments.done', () => {
        const parser = createBrowserSseParser('responses');
        const b1 = parser.push(
            'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"fc_1","name":"sr_zones"}}\n\n'
            + 'data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"symbol\\":\\"SOLUSDT\\"}"}\n\n'
            + 'data: {"type":"response.function_call_arguments.done","output_index":0}\n\n',
        );
        assert.equal(b1.readyToolCalls?.length, 1);
        assert.equal(b1.readyToolCalls?.[0]?.name, 'sr_zones');
        assert.deepEqual(b1.readyToolCalls?.[0]?.arguments, { symbol: 'SOLUSDT' });
    });
});
