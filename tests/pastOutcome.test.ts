import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { __futuresRateLimitTestHooks } from '../src/services/analysis/marketData/binanceFetch';

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 1, 12);
after(() => __futuresRateLimitTestHooks.reset());

/** One-minute candles of [high, low]. The larger sizes answer with nothing. */
const answerWith = (bars: Array<[number, number]>) => {
    __futuresRateLimitTestHooks.reset();
    __futuresRateLimitTestHooks.setFetchImpl(async url => {
        if (!url.includes('klines')) return Response.json({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING' }] });
        const rows = url.includes('interval=1m')
            ? bars.map(([high, low], i) => [START + i * MINUTE, String(low), String(high), String(low), String(high), '1', START + (i + 1) * MINUTE - 1])
            : [];
        return Response.json(rows);
    });
};

const PLAN = {
    direction: 'Long', entryPoints: [{ price: '100' }], stopLoss: '95', takeProfit: [{ price: '110' }, { price: '120' }],
};
const calm = (count: number) => Array.from({ length: count }, (): [number, number] => [104, 101]);

const check = async (bars: Array<[number, number]>, madeAt = START) => {
    const { checkPastOutcome } = await import('../src/services/backtesting/pastOutcome');
    answerWith(bars);
    return checkPastOutcome(PLAN as never, 'BTCUSDT', new Date(madeAt).toISOString());
};

test('a past check tells an entry that was never reached from a trade still open', async () => {
    assert.equal((await check(calm(20))).outcome, 'ENTRY_NOT_TRIGGERED');
    assert.equal((await check([[101, 100], ...calm(20)], START + MINUTE / 2)).outcome, 'STILL_OPEN');
    assert.equal((await check([[101, 100]], START + MINUTE / 3)).outcome, 'NO_DATA', 'one candle says nothing');
});

test('a past check gives the exit, its time and the result in R', async () => {
    const won = await check([[101, 100], ...calm(5), [121, 101], ...calm(10)], START + 1000);
    assert.equal(won.outcome, 'TP_HIT');
    assert.equal(won.hitTarget, 'TP2');
    assert.equal(won.priceAtHit, 115, 'half closed at 110 and half at 120');
    assert.equal(won.realizedR, 3);
    assert.equal(won.timeToOutcome, '5m');

    const lost = await check([[101, 100], ...calm(5), [101, 92], ...calm(10)], START + 2000);
    assert.equal(lost.outcome, 'SL_HIT');
    assert.equal(lost.slHit?.price, 92.5, 'the hard stop, at one and a half times the distance');
    assert.ok((lost.excursions?.maePercent ?? 0) > 7);
});
