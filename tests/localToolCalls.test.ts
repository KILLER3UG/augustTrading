/**
 * O-161: the tool-call shapes local models print. An LM Studio model (LFM3,
 * Qwen3-Coder template) emitted `<tool_call><function=…><parameter=…>` and the
 * desk bounced every call as "malformed" until the rounds ran out, then the
 * model answered from a guess. These are read as the calls they are, typed by
 * each tool's own schema; the named protocol is unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const backing = new Map<string, string>();
const storageShim = {
    get length() { return backing.size; },
    clear: () => { backing.clear(); },
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    getItem: (k: string): string | null => (backing.has(k) ? (backing.get(k) as string) : null),
    setItem: (k: string, v: string): void => { backing.set(k, String(v)); },
    removeItem: (k: string): void => { backing.delete(k); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storageShim;
if (!g.sessionStorage) g.sessionStorage = storageShim;
if (!g.window) g.window = { localStorage: storageShim, sessionStorage: storageShim, setTimeout, clearTimeout };

const { parseTextToolCalls, malformedToolCallReason } = await import('../src/services/analysis/DeskToolsService');

// Verbatim from the LM Studio request log (lfm3-vl-2b-trading-v4_sft_mm, 2026-12-04).
const LFM_OUTPUT = `</think><tool_call>
<function=get_chart_view>
<parameter=symbol>
BTCUSDT
</parameter>
<parameter=if_revision>
rev-58f7d859
</parameter>
</function>
</tool_call>

<tool_call>
<function=get_market_packet>
<parameter=symbol>
BTCUSDT
</parameter>
</function>
</tool_call>`;

test('the XML shape (Qwen3-Coder / LFM) is read as two real calls', () => {
    const calls = parseTextToolCalls(LFM_OUTPUT);
    assert.deepEqual(calls.map(c => c.name), ['get_chart_view', 'get_market_packet']);
    assert.deepEqual(calls[0].arguments, { symbol: 'BTCUSDT', if_revision: 'rev-58f7d859' });
    assert.deepEqual(calls[1].arguments, { symbol: 'BTCUSDT' });
});

test('XML values are typed by the tool schema: strings stay text, numbers become numbers', () => {
    const [call] = parseTextToolCalls('<tool_call><function=watch_price><parameter=symbol>1000PEPEUSDT</parameter><parameter=level>0.0123</parameter></function></tool_call>');
    assert.equal(call.name, 'watch_price');
    assert.equal(call.arguments.symbol, '1000PEPEUSDT');
    assert.equal(call.arguments.level, 0.0123);
});

test('the JSON shape (Hermes / Qwen2.5) is read too; a nameless or broken one is not', () => {
    const calls = parseTextToolCalls('<tool_call>{"name": "get_key_levels", "arguments": {"symbol": "BTCUSDT", "interval": "15m"}}</tool_call>');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'get_key_levels');
    assert.deepEqual(calls[0].arguments, { symbol: 'BTCUSDT', interval: '15m' });
    assert.equal(parseTextToolCalls('<tool_call>{"arguments": {}}</tool_call>').length, 0);
    assert.equal(parseTextToolCalls('<tool_call>{not json}</tool_call>').length, 0);
});

test('the named protocol is unchanged, and an unclosed XML call is still a syntax error to repair', () => {
    const named = parseTextToolCalls('<tool_call name="get_key_levels">{"symbol":"ETHUSDT"}</tool_call>');
    assert.deepEqual(named.map(c => [c.name, c.arguments.symbol]), [['get_key_levels', 'ETHUSDT']]);
    const cut = '<tool_call><function=get_key_levels><parameter=symbol>BTCUSDT</parameter>';
    assert.equal(parseTextToolCalls(cut).length, 0);
    assert.ok(malformedToolCallReason(cut));
    assert.equal(parseTextToolCalls('no tools here').length, 0);
});
