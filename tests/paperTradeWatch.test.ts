import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';
import { createPaperAccount, type PaperPosition } from '../src/services/paper/paperCore';
import {
    createProfileWatchTracker,
    detectTradeWatchEvents,
    DEFAULT_TRADE_WATCH_CONFIG,
} from '../src/services/paper/paperTradeWatchCore';
import { parseSupervisorDecision, validateSupervisorDecision } from '../src/services/paper/paperSupervisorDecision';
import {
    __resetTradeWatchBusForTests,
    currentWatchCursor,
    getTrackedLiveMarks,
    getRecentTradeWatchEvents,
    getBtcMove5mPct,
    ingestPaperWatchTick,
    recordLiveMarkForWatch,
    waitForTradeWatchEvents,
    writeProfileWatchConfig,
} from '../src/services/paper/paperTradeWatchBus';

installStorageShim();
installWindowShim();
installDocumentShim();

const sampleShort = (overrides: Partial<PaperPosition> = {}): PaperPosition => ({
    id: 'pos-1',
    symbol: 'BNBUSDT',
    side: 'short',
    qty: 2,
    entryPrice: 460,
    liquidationPrice: 462.3,
    stopLoss: 462,
    takeProfits: [457, 454],
    leverage: 100,
    marginUsd: 9.2,
    riskUsd: 4,
    entryFeeUsd: 0.18,
    openedAt: 1_700_000_000_000,
    fundingPaidUsd: 0,
    lastFundingSlotMs: 1_700_000_000_000,
    closedQty: 0,
    entryContext: { initialStopLoss: 462 } as PaperPosition['entryContext'],
    ...overrides,
});

describe('paperTradeWatchCore — live event detection & supervisor safety', () => {
    it('detects fills, partial/full closes, R milestones once, proximity, giveback, BTC shock, and 5m close', () => {
        const tracker = createProfileWatchTracker();
        const acct = createPaperAccount(null, 1_700_000_000_000);
        const pos = sampleShort();
        acct.positions = [pos];

        const t0 = 1_700_000_100_000;
        // First seed at entry emits fill event when broker reports pending_fill with positionId.
        const evFill = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 460.0, nowMs: t0,
            tickEvents: [{ type: 'pending_fill', symbol: 'BNBUSDT', orderId: 'ord-1', positionId: pos.id, at: t0, line: 'filled' }],
        });
        assert.deepEqual(evFill.map(e => e.kind), ['order_filled']);
        assert.equal(evFill[0].severity, 'info');

        // Mark @ 458.0 -> +1.0R (crosses +0.5R, +0.75R, +1.0R once each).
        const ev1 = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 458.0, nowMs: t0 + 1_000,
        });
        assert.deepEqual(ev1.map(e => e.kind), ['r_milestone', 'r_milestone', 'r_milestone']);

        // Repeating the same price emits ZERO duplicate milestone events.
        const ev1Repeat = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 458.0, nowMs: t0 + 5_000,
        });
        assert.equal(ev1Repeat.length, 0);

        // Mark @ 457.3 -> within 15% of TP1 (457) -> tp_proximity.
        const evTp = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 457.3, nowMs: t0 + 10_000,
        });
        assert.ok(evTp.some(e => e.kind === 'tp_proximity'));

        // Giveback from peak +1.35R down to +0.5R triggers profit_giveback.
        const evGiveback = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 459.0, nowMs: t0 + 20_000,
        });
        assert.ok(evGiveback.some(e => e.kind === 'profit_giveback'));

        // Near SL (20% buffer left) + adverse BTC +0.50% shock.
        const evUrgent = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 461.6,
            btcMove5mPct: 0.5, nowMs: t0 + 30_000,
        });
        assert.ok(evUrgent.some(e => e.kind === 'sl_proximity'));
        assert.ok(evUrgent.some(e => e.kind === 'btc_shock'));

        // Partial exit while position stays in account.positions sets partialExit: true and realizedPnlUsd.
        const evPartial = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 457.0, nowMs: t0 + 40_000,
            settlements: [{
                positionId: pos.id, symbol: 'BNBUSDT', side: 'short', qty: 1,
                entryPrice: 460, exitPrice: 457, leverage: 100, exitReason: 'tp',
                grossPnlUsd: 3, feesUsd: 0.2, fundingPaidUsd: 0, netPnlUsd: 2.8, rMultiple: 1.4,
                openedAt: t0, closedAt: t0 + 40_000,
            }],
        });
        const closeEv = evPartial.find(e => e.kind === 'position_closed');
        assert.equal(closeEv?.partialExit, true);
        assert.equal(closeEv?.realizedPnlUsd, 2.8);

        // SL settlement uses urgent severity.
        acct.positions = [];
        const evSl = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 462.0, nowMs: t0 + 50_000,
            settlements: [{
                positionId: pos.id, symbol: 'BNBUSDT', side: 'short', qty: 1,
                entryPrice: 460, exitPrice: 462, leverage: 100, exitReason: 'sl',
                grossPnlUsd: -2, feesUsd: 0.2, fundingPaidUsd: 0, netPnlUsd: -2.2, rMultiple: -1.1,
                openedAt: t0, closedAt: t0 + 50_000,
            }],
        });
        assert.equal(evSl[0]?.severity, 'urgent');
        assert.equal(evSl[0]?.partialExit, false);

        // Crossing into the next 5m candle bucket emits candle_close.
        acct.positions = [pos];
        detectTradeWatchEvents(tracker, { profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 460.0, nowMs: t0 });
        const evCandle = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 459.5,
            config: { ...DEFAULT_TRADE_WATCH_CONFIG, candleReviewTf: '5m' },
            nowMs: t0 + 300_000,
        });
        assert.ok(evCandle.some(e => e.kind === 'candle_close'));
    });

    it('suppresses false milestone burst on app restart and keeps 1R stable after SL moves to BE', () => {
        const tracker = createProfileWatchTracker();
        const acct = createPaperAccount(null, 1_700_000_000_000);
        // Position already at +1.0R with SL moved to breakeven (460.0) and persisted lowPrice 457.5 (+1.25R peak).
        const pos = sampleShort({ stopLoss: 460.0, lowPrice: 457.5 });
        acct.positions = [pos];

        // First seed after restart: pre-marks already-crossed milestones (zero false burst!).
        const seeded = detectTradeWatchEvents(tracker, {
            profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 458.0, nowMs: 1_700_000_100_000,
        });
        assert.equal(seeded.filter(e => e.kind === 'r_milestone').length, 0);

        // PARTIAL_TP still works cleanly after SL moved to BE because R uses initialStopDistance (2.0), not live stopLoss!
        const pt = validateSupervisorDecision({ action: 'PARTIAL_TP', closePct: 50, reason: 'bank into support' }, pos, 458.0);
        assert.equal(pt.ok, true);
        assert.equal(pt.decision.closePct, 50);
    });

    it('never widens stops and enforces R floors on TRAIL_BE and PARTIAL_TP', () => {
        const pos = sampleShort();
        const widen = validateSupervisorDecision({ action: 'MODIFY_SL', newStopLoss: 463, reason: 'give room' }, pos, 461);
        assert.equal(widen.ok, false);
        assert.equal(widen.decision.action, 'HOLD');

        const tighten = validateSupervisorDecision({ action: 'MODIFY_SL', newStopLoss: 461, reason: 'behind lower high' }, pos, 458.5);
        assert.equal(tighten.ok, true);
        assert.equal(tighten.decision.newStopLoss, 461);

        const beEarly = validateSupervisorDecision({ action: 'TRAIL_BE', reason: 'too early' }, pos, 459.5);
        assert.equal(beEarly.ok, false);
        const beValid = validateSupervisorDecision({ action: 'TRAIL_BE', reason: 'lock profit' }, pos, 458.5);
        assert.equal(beValid.ok, true);
        assert.ok((beValid.decision.newStopLoss ?? 999) < 460);

        const ptLose = validateSupervisorDecision({ action: 'PARTIAL_TP', closePct: 50, reason: 'trim' }, pos, 460.5);
        assert.equal(ptLose.ok, false);
        const ptWin = validateSupervisorDecision({ action: 'PARTIAL_TP', closePct: 90, reason: 'bank into HVN' }, pos, 458.5);
        assert.equal(ptWin.ok, true);
        assert.equal(ptWin.decision.closePct, 75);

        assert.equal(parseSupervisorDecision('not json at all').action, 'HOLD');
    });
});

describe('paperTradeWatchBus — sub-second event-driven wakeup, cursor reset, and abort cleanup', () => {
    beforeEach(() => {
        __resetTradeWatchBusForTests();
    });

    it('wakes parked waitForTradeWatchEvents immediately, handles cursor reset, and honors AbortSignal', async () => {
        const acct = createPaperAccount(null, 1_700_000_000_000);
        acct.positions = [sampleShort()];
        const t0 = 1_700_000_100_000;
        recordLiveMarkForWatch('BTCUSDT', 50_000, t0);
        recordLiveMarkForWatch('BTCUSDT', 50_250, t0 + 35_000); // +0.50% over 35s
        assert.ok((getBtcMove5mPct(t0 + 35_000) ?? 0) >= 0.49);

        // Stale cursor (999 > seqCounter 0) resets cleanly instead of hiding new events!
        const waitPromise = waitForTradeWatchEvents({ profile: 'Gemini', symbol: 'BNBUSDT', sinceSeq: 999, timeoutMs: 5_000 });
        setTimeout(() => {
            ingestPaperWatchTick({
                profile: 'Gemini', account: acct, symbol: 'BNBUSDT', markPrice: 461.6, nowMs: t0 + 35_000,
            });
        }, 25);

        const started = Date.now();
        const res = await waitPromise;
        const elapsed = Date.now() - started;
        assert.equal(res.timedOut, false);
        assert.equal(res.cursorReset, true);
        assert.ok(elapsed < 1_000, `expected <1s reactive wakeup, got ${elapsed}ms`);
        assert.ok(res.events.length > 0);
        assert.equal(res.events[0].profile, 'Gemini');

        // AbortSignal cancels a parked wait immediately without leaking timers.
        const ac = new AbortController();
        const abortPromise = waitForTradeWatchEvents({ profile: 'Gemini', sinceSeq: currentWatchCursor(), timeoutMs: 10_000, signal: ac.signal });
        setTimeout(() => ac.abort(), 20);
        const abortStart = Date.now();
        const aborted = await abortPromise;
        assert.equal(aborted.timedOut, true);
        assert.ok(Date.now() - abortStart < 500);
    });
});

describe('the paper account and the watcher', () => {
    const NOW = 1_798_427_900_000;
    const user = 'watch-broker-user';
    const deps = (mark: number, nowMs: number) => ({
        username: user,
        nowMs,
        knownSymbol: async () => true,
        quoteProvider: async () => ({
            quote: { bestBid: mark - 0.1, bestAsk: mark + 0.1, last: mark }, mark, fundingRate: 0, fundingFrames: [],
        }),
    });

    it('tells of a fill, never takes a limit price for the market price, and lets a guard stop an order', async () => {
        __resetTradeWatchBusForTests();
        const { getPaperAccount, submitPaperOrder } = await import('../src/services/paper/PaperBrokerService');
        const base = { symbol: 'ETHUSDT', side: 'long', risk_pct: 0.2, leverage: 5, override_gates: true } as const;
        const opened = await submitPaperOrder(
            { ...base, action: 'open_market', entry_price: 2000, stop_loss: 1960, take_profits: [2100] }, deps(2000, NOW));
        assert.equal(opened.ok, true, opened.reason);
        assert.deepEqual(getRecentTradeWatchEvents({ profile: user }).map(e => e.kind), ['order_filled']);

        const limit = await submitPaperOrder(
            { ...base, action: 'open_limit', entry_price: 1965, stop_loss: 1940, take_profits: [2100] }, deps(2000, NOW + 1_000));
        assert.equal(limit.ok, true, limit.reason);
        assert.equal(getTrackedLiveMarks().ETHUSDT, 2000);
        assert.equal(getRecentTradeWatchEvents({ profile: user }).length, 1, 'a waiting limit is no event');

        const refused = await submitPaperOrder(
            { action: 'modify_sl_tp', symbol: 'ETHUSDT', position_id: opened.positionId, stop_loss: 1970 },
            { ...deps(2000, NOW + 2_000), preCommitGuard: () => 'the stop moved meanwhile' });
        assert.equal(refused.error, 'pre_commit_guard_refused');
        assert.equal((await getPaperAccount(user, NOW)).positions[0].stopLoss, 1960);
    });

    it('does not report what a second coin had already passed before the restart', () => {
        __resetTradeWatchBusForTests();
        const account = createPaperAccount(null, NOW);
        account.positions = [sampleShort(), sampleShort({ id: 'pos-2', symbol: 'SOLUSDT' })];
        const kinds = ['BNBUSDT', 'SOLUSDT'].flatMap(symbol =>
            ingestPaperWatchTick({ profile: 'Gemini', account, symbol, markPrice: 458, nowMs: NOW }).map(e => e.kind));
        assert.deepEqual(kinds, []);
    });
});

describe('paperTradeSupervisor', () => {
    it('asks the model, moves the stop closer, and in "Alert only" only says so', async () => {
        const NOW = Date.now();
        const user = 'watch-supervisor-user';
        // Candles are not needed here, and the test must not ask Binance.
        const realFetch = globalThis.fetch;
        globalThis.fetch = (async () => Response.json([], { status: 500 })) as typeof fetch;
        let asked = 0;
        const model = createServer((req, res) => {
            asked += 1;
            req.resume();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            const content = '{"action":"TRAIL_BE","reason":"momentum is stalling at +1R"}';
            res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
        });
        await new Promise<void>(ready => { model.listen(0, '127.0.0.1', ready); });
        const { port } = model.address() as AddressInfo;
        const { addCustomProvider } = await import('../src/services/infrastructure/ProviderConfigService');
        const { getPaperAccount, submitPaperOrder } = await import('../src/services/paper/PaperBrokerService');
        const { evaluateTradeSupervisorEvent } = await import('../src/services/paper/paperTradeSupervisor');
        try {
            __resetTradeWatchBusForTests();
            await addCustomProvider({
                id: 'watch-model', name: 'Watch model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k',
                apiFormat: 'chat_completions', models: ['m'], selectedModel: 'm',
            });
            const quote = { bestBid: 1999.9, bestAsk: 2000.1, last: 2000 };
            const opened = await submitPaperOrder({
                action: 'open_market', symbol: 'ETHUSDT', side: 'long', risk_pct: 0.2, leverage: 5,
                entry_price: 2000, stop_loss: 1960, take_profits: [2100], override_gates: true,
            }, {
                username: user, nowMs: NOW, knownSymbol: async () => true,
                quoteProvider: async () => ({ quote, mark: 2000, fundingRate: 0, fundingFrames: [] }),
            });
            assert.equal(opened.ok, true, opened.reason);
            const account = await getPaperAccount(user);
            const [event] = ingestPaperWatchTick({ profile: user, account, symbol: 'ETHUSDT', markPrice: 2042, nowMs: NOW + 1_000 });
            assert.equal(event.kind, 'r_milestone');
            const review = (nowMs: number) => evaluateTradeSupervisorEvent(event, {
                getAccount: getPaperAccount,
                submitOrder: (order, username, opts) => submitPaperOrder(order, {
                    username, ...opts,
                    quoteProvider: async () => ({ quote: { last: 2042 }, mark: 2042, fundingRate: 0, fundingFrames: [] }),
                    knownSymbol: async () => true,
                }),
            }, nowMs);
            const last = () => getRecentTradeWatchEvents({ profile: user }).at(-1);

            writeProfileWatchConfig({ autoManage: false }, user);
            await review(NOW + 2_000);
            assert.equal(asked, 1);
            assert.equal(last()?.executed, false);
            assert.equal((await getPaperAccount(user)).positions[0].stopLoss, 1960);

            writeProfileWatchConfig({ autoManage: true }, user);
            await review(NOW + 3_000);
            assert.equal(asked, 1, 'a second review waits for the pause between two');
            await review(NOW + 60_000);
            assert.equal(last()?.executed, true, last()?.summary);
            const [position] = (await getPaperAccount(user)).positions;
            assert.ok(position.stopLoss > position.entryPrice && position.stopLoss < 2002, String(position.stopLoss));

            await review(NOW + 120_000);
            assert.equal(last()?.action, 'HOLD', 'the stop is already there');
        } finally {
            globalThis.fetch = realFetch;
            model.close();
        }
    });
});
