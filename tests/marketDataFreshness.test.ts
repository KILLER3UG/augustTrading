/**
 * marketDataFreshness.test.ts — candles are only as good as when they were asked for:
 *  - a host that replies with nothing has not answered
 *  - a cached copy is dropped once its newest bar has closed
 *  - re-saving a trade's outcome does not make it a new result
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { __futuresRateLimitTestHooks } from '../src/services/analysis/marketData/binanceFetch';
import { fetchFuturesOHLCV } from '../src/services/analysis/MarketDataService';
import { fetchRecentForTools } from '../src/services/analysis/marketTools';
import { journalStreak } from '../src/services/trade/amtSnapshotTool';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';
import { withCorrectedOutcome } from '../src/utils/tradeCorrection';

const HALF_HOUR = 1_800_000;
const BAR_OPEN = Date.UTC(2026, 0, 5, 12);

const row = (time: number, close: number): unknown[] =>
    [time, '100', '110', '90', String(close), '10', time + HALF_HOUR - 1, '1000', 5, '5', '500', '0'];

describe('market data freshness', () => {
    beforeEach(() => {
        __futuresRateLimitTestHooks.reset();
        mock.timers.enable({ apis: ['Date'], now: BAR_OPEN + HALF_HOUR - 10_000 });
    });
    afterEach(() => {
        mock.timers.reset();
        __futuresRateLimitTestHooks.reset();
    });

    for (const status of [200, 202]) it(`asks the next host when one replies ${status} with an empty body`, async () => {
        const hosts: string[] = [];
        __futuresRateLimitTestHooks.setFetchImpl(async url => {
            if (!url.includes('/klines')) return new Response('{}', { status: 503 });
            hosts.push(new URL(url).host);
            return hosts.length === 1
                ? new Response('', { status })
                : new Response(JSON.stringify([row(BAR_OPEN - HALF_HOUR, 100), row(BAR_OPEN, 101)]), { status: 200 });
        });
        const candles = await fetchFuturesOHLCV('SOLUSDT', '30m', 2);
        assert.equal(candles.length, 2);
        assert.equal(new Set(hosts).size, 2, `asked ${hosts.join(', ')}`);
    });

    it('never passes a half-finished cached bar off as closed', async () => {
        let price = 101;
        let reads = 0;
        __futuresRateLimitTestHooks.setFetchImpl(async url => {
            if (!url.includes('/klines')) return new Response('{}', { status: 503 });
            reads += 1;
            return new Response(JSON.stringify([row(BAR_OPEN - HALF_HOUR, 100), row(BAR_OPEN, price)]), { status: 200 });
        });
        const closes = async (): Promise<number[]> => (await fetchRecentForTools('SOLUSDT', '30m', 2)).map(c => c.close);

        assert.deepEqual(await closes(), [100], 'ten seconds before the close, the newest bar is still open');
        mock.timers.tick(5_000);
        assert.deepEqual(await closes(), [100]);
        assert.equal(reads, 1, 'the cache still serves while the bar is open');

        price = 108; // the last seconds moved the close
        mock.timers.tick(10_000);
        assert.deepEqual(await closes(), [100, 108], 'after the close, the final price and not the cached one');
        assert.equal(reads, 2);
    });

    it('dates an answer by its question: one that arrives after the close still holds the open bar', async () => {
        let reads = 0;
        mock.timers.tick(9_000); // one second before the close
        __futuresRateLimitTestHooks.setFetchImpl(async url => {
            if (!url.includes('/klines')) return new Response('{}', { status: 503 });
            reads += 1;
            if (reads === 1) mock.timers.tick(2_000);
            return new Response(JSON.stringify([row(BAR_OPEN - HALF_HOUR, 100), row(BAR_OPEN, reads === 1 ? 101 : 108)]), { status: 200 });
        });
        await fetchFuturesOHLCV('SOLUSDT', '30m', 2);
        const closes = (await fetchRecentForTools('SOLUSDT', '30m', 2)).map(c => c.close);
        assert.deepEqual(closes, [100, 108]);
    });
});

describe('withCorrectedOutcome', () => {
    const NOW = Date.UTC(2026, 0, 20);
    const at = new Date(NOW).toISOString();
    const old = { id: 't', outcome: TradeOutcome.LOSS, timestamp: '2026-01-01T00:00:00Z', outcomeResolvedAt: '2026-01-02T00:00:00Z' } as unknown as LoggedTrade;

    it('leaves the row alone when the same outcome is saved again, so an old loss is not a new streak', () => {
        const saved = withCorrectedOutcome(old, TradeOutcome.LOSS, at);
        assert.equal(saved, old);
        assert.equal(journalStreak([saved], NOW), 0);
    });

    it('stamps a changed outcome and keeps the value it replaced', () => {
        const saved = withCorrectedOutcome(old, TradeOutcome.WIN, at);
        assert.deepEqual(
            [saved.outcome, saved.correctedFrom, saved.correctedAt, saved.outcomeResolvedAt, saved.resolutionSource],
            [TradeOutcome.WIN, TradeOutcome.LOSS, at, at, 'correction'],
        );
    });
});
