/**
 * A paper receipt line names the price the order really has. The lines rounded
 * every price to two decimals, so a limit at 0.00001111 read "@ 0" and an entry
 * at 1.235 read "@ 1.24" while the stored order was exact.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPaperAccount } from '../src/services/paper/paperCore';
import { placePaperOrder } from '../src/services/paper/paperOrders';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const limitLine = (price: number): string => {
    const receipt = placePaperOrder({
        account: createPaperAccount({ enabled: true }, NOW),
        input: { action: 'open_limit', symbol: 'COINUSDT', side: 'long', notional_usd: 100, leverage: 2, entry_price: price, stop_loss: price * 0.97 },
        quote: { bestBid: price, bestAsk: price, last: price },
        nowMs: NOW, isKnownSymbol: () => true, nextId: prefix => `${prefix}-test`,
    });
    assert.equal(receipt.ok, true, receipt.reason);
    return receipt.events![0]!.line;
};

describe('paper receipt prices', () => {
    it('prints cheap and mid-priced coins at their real price', () => {
        for (const [price, text] of [[1.235, '1.235'], [0.00001111, '0.00001111'], [0.0000004321, '0.0000004321'], [12.345, '12.345'], [0.5, '0.5'], [49_640.25, '49640.25']] as const) {
            assert.ok(limitLine(price).includes(` @ ${text} · resting`), limitLine(price));
        }
    });
});
