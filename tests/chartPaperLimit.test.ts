/** Chart menu › "Stage Paper Limit": the order it sends is one the paper account takes. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim({ initial: [['last_active_user', 'chart-limit']], session: true });
installWindowShim({ localStorage: storage });
installDocumentShim();

const { chartPaperLimit, placeChartPaperLimit } = await import('../src/components/trade/chartPaperLimit');
const { submitPaperOrder, getPaperAccount } = await import('../src/services/paper/PaperBrokerService');

for (const side of ['long', 'short'] as const) {
    it(`a ${side} staged from the chart rests in the account at the trader's own risk`, async () => {
        const order = chartPaperLimit('BTCUSDT', 50_000, side, 500, { riskPercent: 1, leverage: 5 });
        const receipt = await submitPaperOrder(order, { knownSymbol: async () => true, markPrices: { BTCUSDT: 50_000 } });
        assert.equal(receipt.ok, true, receipt.reason);
        const resting = (await getPaperAccount()).pendingOrders.find(o => o.side === side);
        assert.ok(resting);
        assert.equal(Math.round(resting.qty * 500), 100); // 1% of the $10,000 account at the stop
        assert.equal(resting.leverage, 5);
        assert.deepEqual([resting.stopLoss, resting.takeProfits], side === 'long' ? [49_500, [51_000]] : [50_500, [49_000]]);
    });
}

it('a very tight stop goes in smaller, at the same stop, and says so', async () => {
    const deps = { username: 'tight-stop', knownSymbol: async () => true, markPrices: { BTCUSDT: 50_000 } };
    const order = chartPaperLimit('BTCUSDT', 50_000, 'long', 25, { riskPercent: 1, leverage: 5 });
    assert.equal((await submitPaperOrder(order, deps)).error, 'margin_insufficient', 'refused at the full size');
    const { receipt, cut } = await placeChartPaperLimit(order, deps);
    assert.equal(receipt.ok, true, receipt.reason);
    const resting = (await getPaperAccount('tight-stop')).pendingOrders[0];
    assert.deepEqual([resting.stopLoss, Math.round(resting.qty * 50_000), Math.round(resting.qty * 25)], [49_975, 50_000, 25]);
    assert.match(cut, /risks only \$25\.00/);
});

it('an order that fits is not touched, and another refusal stays a refusal', async () => {
    const deps = { username: 'fits', knownSymbol: async () => true, markPrices: { BTCUSDT: 50_000 } };
    assert.equal((await placeChartPaperLimit(chartPaperLimit('BTCUSDT', 50_000, 'long', 500, { riskPercent: 1, leverage: 5 }), deps)).cut, '');
    const refused = await placeChartPaperLimit(chartPaperLimit('BTCUSDT', 50_000, 'long', 500, { riskPercent: 5, leverage: 5 }), deps);
    assert.deepEqual([refused.receipt.error, refused.cut], ['risk_exceeded', '']);
});
