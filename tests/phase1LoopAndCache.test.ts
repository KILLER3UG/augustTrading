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
    shouldRefreeze,
} from '../src/services/trade/systemPrefixCore';
import * as chatStore from '../src/services/trade/chatStore';
import { commitTurnRevert, stageTurnRevert } from '../src/services/trade/turnRevertStore';
import { createRunCoordinator } from '../src/services/trade/runCoordinator';
import {
    TERMINAL_DECISION_TOOLS,
    buildInvalidJsonToolResult,
    buildLastStepToolRejection,
    classifyStepRecovery,
    filterToolsForLastStep,
    invalidToolCallRawJson,
} from '../src/services/analysis/deskTools/stepRecoveryCore';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';
import { createBrowserSseParser } from '../src/services/providers/GenericProviderService';

installStorageShim();
installWindowShim();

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

    it('counts markers already on gateway messages toward the 4-breakpoint budget, as the Anthropic path does', () => {
        const marked = (n: number) => ({
            role: 'user',
            content: Array.from({ length: n }, (_, i) => ({ type: 'text', text: `p${i}`, cache_control: { type: 'ephemeral' } })),
        });
        const countAll = (msgs: ReadonlyArray<{ content: unknown }>): number => msgs
            .flatMap(m => (Array.isArray(m.content) ? m.content as Array<{ cache_control?: unknown }> : []))
            .filter(part => part.cache_control !== undefined).length;
        const withPrior = (n: number) => [{ role: 'system', content: 'sys' }, marked(n), { role: 'user', content: 'hi' }];

        const full = withPrior(4);
        assert.equal(applyGatewayChatCompletionsCache(full, ANTHROPIC_EXPLICIT_CACHE), full);
        assert.equal(countAll(applyGatewayChatCompletionsCache(withPrior(3), ANTHROPIC_EXPLICIT_CACHE)), 4);
        assert.equal(countAll(applyGatewayChatCompletionsCache(withPrior(1), ANTHROPIC_EXPLICIT_CACHE)), 3);
        const anthropic = applyAnthropicCacheBreakpoints({ messages: withPrior(3).slice(1) }, ANTHROPIC_EXPLICIT_CACHE);
        assert.equal(countAll(anthropic.messages as Array<{ content: unknown }>), 4);
    });

    it('never double-marks a multipart gateway message whose trailing non-thinking part is already cached', () => {
        const msgs = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'part 1' },
                    { type: 'text', text: 'part 2', cache_control: { type: 'ephemeral' } },
                    { type: 'thinking', text: 'internal' },
                ],
            },
        ];
        const out = applyGatewayChatCompletionsCache(msgs, ANTHROPIC_EXPLICIT_CACHE);
        assert.equal(out, msgs);
        assert.equal((out[0].content[0] as { cache_control?: unknown }).cache_control, undefined);
        assert.equal((out[0].content[2] as { cache_control?: unknown }).cache_control, undefined);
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

    it('repeats the delta while the prefix is stale: an aborted turn loses nothing, nor does the turn after a good one', () => {
        resetStableSystemPrompt('sess-2');
        const before = [{ key: 'skills', content: 'skill A' }, { key: 'memory', content: 'mem 1' }];
        const after = [{ key: 'skills', content: 'skill A + B' }];
        const t1 = prepareStableSystemPrompt('sess-2', 'BASE', before);
        const sent = prepareStableSystemPrompt('sess-2', 'BASE', after);
        const next = prepareStableSystemPrompt('sess-2', 'BASE', after);
        assert.deepEqual(sent.changedKeys, ['skills', 'memory']);
        assert.ok(sent.delta?.includes('<section name="memory" removed="true" />'));
        assert.equal(next.system, t1.system);
        assert.equal(next.delta, sent.delta);
        // Back to the frozen text: the prefix is right again, so nothing rides.
        assert.equal(prepareStableSystemPrompt('sess-2', 'BASE', before).delta, null);
        resetStableSystemPrompt('sess-2');
    });

    it('freezes a new prefix when the standing instructions change inside a session', () => {
        resetStableSystemPrompt('sess-3');
        const sections = [{ key: 'skills', content: 'skill A' }];
        prepareStableSystemPrompt('sess-3', 'RISK 1%', sections);
        const switched = prepareStableSystemPrompt('sess-3', 'RISK 0.5%', sections);
        assert.equal(switched.system, 'RISK 0.5%\n\nskill A');
        assert.equal(switched.delta, null);
        assert.equal(prepareStableSystemPrompt('sess-3', 'RISK 0.5%', sections).system, switched.system);
        resetStableSystemPrompt('sess-3');
    });

    it('drops the frozen prefix when a rewind commits and when the session is deleted', () => {
        prepareStableSystemPrompt('sess-4', 'BASE', []);
        stageTurnRevert('sess-4', 'e1', 'old prompt');
        commitTurnRevert('sess-4');
        assert.equal(hasFrozenSystemPrompt('sess-4'), false);

        const sid = chatStore.addSession({}, false);
        prepareStableSystemPrompt(sid, 'BASE', []);
        chatStore.removeSession(sid);
        assert.equal(hasFrozenSystemPrompt(sid), false);
    });

    it('refreezes only once a repeated delta has cost as much as the prompt and history it re-reads', () => {
        // One turn, however large, never refreezes; nor does a second.
        assert.equal(shouldRefreeze({ frozenChars: 100, deltaChars: 10_000, sameDeltaTurns: 1 }), false);
        assert.equal(shouldRefreeze({ frozenChars: 100, deltaChars: 10_000, sameDeltaTurns: 2 }), false);
        // Break-even: 3 × 400 = 1200 against a 1000 + 200 re-read.
        assert.equal(shouldRefreeze({ frozenChars: 1000, deltaChars: 400, sameDeltaTurns: 3, historyChars: 200 }), true);
        assert.equal(shouldRefreeze({ frozenChars: 1000, deltaChars: 400, sameDeltaTurns: 3, historyChars: 201 }), false);
    });

    it('freezes the lasting context into a new prefix, and leaves context that moves every turn as a delta', () => {
        resetStableSystemPrompt('sess-5');
        const base = 'B'.repeat(200);
        const frozen = prepareStableSystemPrompt('sess-5', base, [{ key: 'ctx', content: 'BTC 1h' }]);
        const moved = [{ key: 'ctx', content: `ETH 4h ${'x'.repeat(200)}` }];
        assert.ok(prepareStableSystemPrompt('sess-5', base, moved).delta);
        assert.ok(prepareStableSystemPrompt('sess-5', base, moved).delta);
        const third = prepareStableSystemPrompt('sess-5', base, moved);
        assert.equal(third.delta, null);
        assert.notEqual(third.system, frozen.system);
        assert.ok(third.system.includes('ETH 4h'));
        assert.equal(prepareStableSystemPrompt('sess-5', base, moved).system, third.system);

        // The same turns behind a long history stay a delta: the re-read costs more.
        resetStableSystemPrompt('sess-5');
        prepareStableSystemPrompt('sess-5', base, [{ key: 'ctx', content: 'BTC 1h' }], 50_000);
        for (let i = 0; i < 5; i++) assert.ok(prepareStableSystemPrompt('sess-5', base, moved, 50_000).delta);

        // A delta that differs every turn never counts past one.
        resetStableSystemPrompt('sess-5');
        prepareStableSystemPrompt('sess-5', base, [{ key: 'ctx', content: 'BTC 1h' }]);
        for (let i = 0; i < 6; i++) {
            assert.ok(prepareStableSystemPrompt('sess-5', base, [{ key: 'ctx', content: `tick ${i} ${'x'.repeat(400)}` }]).delta);
        }
        resetStableSystemPrompt('sess-5');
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
