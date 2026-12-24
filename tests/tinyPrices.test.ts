/** A coin under a cent prints its own price, not "0.01". */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { fmtPriceShort } from '../src/utils/formatters';
import { buildPositionBoxAuditPrompt } from '../src/services/trade/positionHandleCore';
import { bestSetupsToMarkdown } from '../src/services/trade/bestSetups';

it('two different prices of a cheap coin never print the same', () => {
    assert.deepEqual([0.0071234, 0.0069871, 0.00001234].map(fmtPriceShort), ['0.007123', '0.006987', '0.00001234']);
});
it('bigger prices print as before', () => {
    assert.deepEqual([48_325.14, 151.237, 0].map(fmtPriceShort), ['48,325', '151.24', '0']);
});
it('the market scan prints the price of a very cheap coin', () => {
    const row = { symbol: 'KOMAUSDT', direction: 'long', score: 5, price: 0.0000071234, change24h: 1, quoteVolume: 1e6, rsi14: 50, regime: 'range', edge: '', setups: [], reasons: [] };
    const text = bestSetupsToMarkdown({ ranked: [row], scanned: 1, withSetups: 1, eligible: 1 } as never, { interval: '1h', minScore: 1 });
    assert.match(text, /price 0\.000007123 /);
});
it('the audit question keeps entry and stop of a very cheap coin apart', () => {
    const text = buildPositionBoxAuditPrompt('XUSDT', { direction: 'LONG', entry: 0.00004512, stopLoss: 0.0000448, takeProfit: 0.0000461, netRR: 2, riskUsd: null, qty: null } as never);
    assert.match(text, /Entry 0\.00004512, SL 0\.0000448, TP 0\.0000461 /);
});
