import test from 'node:test';
import assert from 'node:assert/strict';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();
installDocumentShim();

const DAY = 86_400_000;
const STEP: Record<string, number> = { '5m': 300_000, '1h': 3_600_000 };

type Shape = (time: number) => { mid: number; high?: number; low?: number };
let market: { now: number; shape: Shape } = { now: 0, shape: () => ({ mid: 100 }) };

/** The market the tools see: the candle at any time is what `shape` says, and none is newer than `now`. */
const serveCandles = (now: number, shape: Shape): void => { market = { now, shape }; };

// The app keeps the `fetch` it finds when it loads, so this one must be in place before the first import.
globalThis.fetch = (async (input: unknown) => {
    const query = new URL(String(input)).searchParams;
    const step = STEP[query.get('interval') ?? ''];
    if (!step) return new Response('[]', { status: 200 });
    const limit = Number(query.get('limit') ?? 500);
    const end = Math.min(Number(query.get('endTime') ?? market.now), market.now);
    const start = Number(query.get('startTime') ?? end - (limit - 1) * step);
    const rows: unknown[] = [];
    for (let time = Math.ceil(start / step) * step; time <= end && rows.length < limit; time += step) {
        const { mid, high = mid + 0.2, low = mid - 0.2 } = market.shape(time);
        rows.push([time, `${mid}`, `${high}`, `${low}`, `${mid}`, '100', time + step - 1, `${100 * mid}`, 10, '50', '0', '0']);
    }
    return new Response(JSON.stringify(rows), { status: 200 });
}) as typeof fetch;

test('a POC that a later day traded through is not naked, even when today did not reach it', async () => {
    const { runNakedPocsTool } = await import('../src/services/analysis/marketTools');
    const now = Date.UTC(2026, 10, 18, 12);
    const today = Date.UTC(2026, 10, 18);
    // Three days ago 100, two days ago 110 with one dip through 100, yesterday 120, today 130.
    const midOfDay = [130, 120, 110, 100];
    serveCandles(now, time => {
        const daysAgo = Math.max(0, Math.ceil((today - time) / DAY));
        const mid = midOfDay[daysAgo] ?? 90;
        return daysAgo === 2 && (time % DAY) === DAY / 2 ? { mid, low: 99 } : { mid };
    });
    const { values } = JSON.parse(await runNakedPocsTool('NAKEDUSDT', 'day', 3, now));
    assert.equal(values.sessions_scanned, 3);
    assert.deepEqual(values.naked.map((row: { poc: number }) => Math.round(row.poc)).sort(), [110, 120]);
});

test('late in a month, the previous month still counts from its first day', async () => {
    const { buildSessionLevels } = await import('../src/services/analysis/marketTools/sessionLevels');
    const now = Date.UTC(2026, 9, 30, 12);
    const spike = Date.UTC(2026, 8, 2, 6);
    serveCandles(now, time => (time === spike ? { mid: 100, high: 140 } : { mid: 100 + (time / DAY) % 3 }));
    const { rows } = await buildSessionLevels('MONTHUSDT', now);
    assert.equal(rows.find(row => row.label === 'prev_month_high')?.price, 140);
});

test('the key levels can be drawn on the chart', async () => {
    const { drawToolLevelsFromCall } = await import('../src/services/trade/drawToolLevels');
    serveCandles(Date.now(), time => ({ mid: 100 + 5 * Math.sin(time / DAY) }));
    const { drawings, error } = await drawToolLevelsFromCall({ tool: 'get_key_levels' }, { symbol: 'DRAWUSDT', interval: '1h' });
    assert.equal(error, undefined);
    assert.ok(drawings.length > 0);
});
