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

test('candles change size without a hole, so a stop hit just after the change is found', async () => {
    const { fetchCandlesSince } = await import('../src/services/backtesting/candlesSince');
    const { checkPastOutcome } = await import('../src/services/backtesting/pastOutcome');
    const sizes: Record<string, number> = { '1m': MINUTE, '15m': 15 * MINUTE, '1h': 60 * MINUTE };
    const madeAt = START + 7 * MINUTE;
    /** Every minute is calm but the first, which enters, and the one that hits the stop. */
    const exchange = (stopAt: number, now: number) => {
        __futuresRateLimitTestHooks.reset();
        __futuresRateLimitTestHooks.setFetchImpl(async url => {
            if (!url.includes('klines')) return Response.json({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING' }] });
            const query = new URL(url, 'https://x').searchParams;
            const size = sizes[query.get('interval')!];
            const rows = [];
            for (let t = Math.ceil(Number(query.get('startTime')) / size) * size; t < now && rows.length < 1500; t += size) {
                const has = (moment: number) => moment >= t && moment < t + size;
                const low = has(stopAt) ? 90 : has(madeAt) ? 100 : 101;
                rows.push([t, '102', '104', String(low), '102', '1', t + size - 1]);
            }
            return Response.json(rows);
        });
    };

    const days = 8 * 24 * 60 * MINUTE;
    exchange(0, START + days);
    const candles = await fetchCandlesSince('BTCUSDT', madeAt);
    const lengths = candles.slice(1).map((candle, i) => candle.time - candles[i].time);
    const steps = candles.map((candle, i) => ({ time: candle.time, length: lengths[i] })).slice(0, -1);
    assert.equal(candles[0].time, madeAt);
    assert.deepEqual([...new Set(lengths)], [MINUTE, 15 * MINUTE, 60 * MINUTE]);
    for (const { time, length } of steps) assert.equal(time % length, 0);

    // The minutes around both changes of size.
    for (const { time } of steps.filter((_, i) => i > 0 && lengths[i] !== lengths[i - 1])) {
        for (const stopAt of [time - MINUTE, time, time + 14 * MINUTE]) {
            exchange(stopAt, START + days);
            assert.equal((await checkPastOutcome(PLAN as never, 'BTCUSDT', new Date(madeAt).toISOString())).outcome, 'SL_HIT');
        }
    }
});
