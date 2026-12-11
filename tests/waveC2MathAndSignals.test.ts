/**
 * Wave C2 regressions (offline: no network, no provider, no DNS).
 *
 * 1. The trigger-bar 1m drill waits for the entry minute.
 * 2. The base rate never grades the sampled bar's own pre-close range.
 * 3. CSV import takes the POSITION side over the fill side.
 * 4. A drawdown kill-switch tick persists with zero trade events.
 * 5. A pre-init autopilot registration is drained, not re-buffered.
 * 6. Newest-first funding history is read oldest-first.
 * 7. The Schaff Trend Cycle is a real oscillator.
 * 8. Symbol extraction is whole-token only.
 * 9. The previous-UTC-day profile window excludes today.
 * 10. Exchange-reading desk tools are marketRead.
 * 11. Interactive drawings are filtered by the active timeframe.
 *
 * Shims are module-scope because `test:fast` shares one process; anything a
 * test mutates is restored in a finally.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}
const storage = globalThis.localStorage as Storage;
if (!g.window) {
    g.window = {
        setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeout(fn, ms, ...a),
        clearTimeout: (id: number) => clearTimeout(id),
        setInterval: (fn: (...a: unknown[]) => void, ms?: number) => setInterval(fn, ms),
        clearInterval: (id: number) => clearInterval(id),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        localStorage: storage,
        location: { hostname: 'localhost' },
    };
} else if (!(g.window as { localStorage?: Storage }).localStorage) {
    (g.window as { localStorage?: Storage }).localStorage = storage;
}

const restoreActiveUser = (t: { after: (fn: () => void) => void }): void => {
    const previous = storage.getItem('last_active_user');
    t.after(() => {
        if (previous === null) storage.removeItem('last_active_user');
        else storage.setItem('last_active_user', previous);
    });
};

test('the trigger-bar 1m drill waits for the entry minute before resolving', async () => {
    const { resolveSignal, SIGNAL_BAR_MS } = await import('../src/services/signals/signalResolver');
    const T0 = 2_000_000_000_000;
    const minute = (i: number, low: number, high: number) => ({
        time: T0 + i * 60_000, open: (low + high) / 2, high, low, close: (low + high) / 2,
    });
    // The coarse bar touches entry, target AND stop. Minute 0 prints the
    // TARGET, minute 3 first touches the entry, minute 4 hits the stop.
    const coarse = [{ time: T0, open: 100, high: 101.2, low: 98.9, close: 100 }];
    const lows = [100.5, 100.5, 100.5, 99.9, 98.9, 100.2, 100.2, 100.2, 100.2, 100.2, 100.2, 100.2];
    const highs = [101.2, 100.6, 100.6, 100.6, 100.3, 100.6, 100.6, 100.6, 100.6, 100.6, 100.6, 100.6];
    const drill = lows.map((low, i) => minute(i, low, highs[i]));
    const draft = resolveSignal(
        { direction: 'long', entry: 100, stop: 99, target: 101, emittedAt: T0, expiresAt: T0 + 2 * SIGNAL_BAR_MS },
        coarse,
        drill,
        T0 + 2 * SIGNAL_BAR_MS,
    );
    assert.ok(draft);
    assert.equal(draft.path, '1m');
    assert.equal(draft.status, 'lost', 'the target printed before the entry cannot win the signal');
});

test('the base rate does not grade the entry bar\'s own pre-close wick', async () => {
    const { baseRateFor } = await import('../src/services/signals/signalAccuracy');
    const BAR = 5 * 60_000;
    const T0 = 2_000_000_000_000;
    const candles = [
        // Touches the target (200) but not the stop (99): graded against its
        // own bar, this would be an instant win.
        { time: T0, open: 100, high: 200, low: 99.5, close: 100 },
        { time: T0 + BAR, open: 100, high: 100.1, low: 99.9, close: 100 },
        { time: T0 + BAR * 2, open: 100, high: 100.1, low: 99.9, close: 100 },
        { time: T0 + BAR * 3, open: 100, high: 100.1, low: 99.9, close: 100 },
    ];
    const rate = baseRateFor(
        { direction: 'long', entry: 100, stop: 99, target: 101, emittedAt: T0, expiresAt: T0 + 2 * BAR },
        candles,
    );
    assert.ok(rate);
    assert.ok(rate.samples > 0);
    assert.equal(rate.hitRate, 0, 'the entry bar\'s own high is before the entry and must not win it');
});

test('a closing SELL on a LONG position imports as Long', async () => {
    const { parseExchangeFillsCsv } = await import('../src/services/tracking/csvFillImportCore');
    const csv = [
        'symbol,side,posside,entry price,closed pnl,fee,time',
        'BTCUSDT,SELL,LONG,100,25,0.5,2024-01-01 00:00:00',
    ].join('\n');
    const result = parseExchangeFillsCsv(csv);
    assert.equal(result.detectedFormat, 'bybit');
    assert.equal(result.rows.length, 1, JSON.stringify(result.errors));
    assert.equal(result.rows[0].analysis?.direction, 'Long', 'the position side wins over the fill side');
});

test('a drawdown kill-switch tick persists even with no trade event', async (t) => {
    const user = 'waveC2-paper-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const now = Date.now();
    const core = await import('../src/services/paper/paperCore');
    const account = core.createPaperAccount({ startingBalanceUsd: 1000, dailyDrawdownKillSwitchPct: 5 }, now);
    account.cashBalanceUsd = 1000;
    account.dayStartEquityUsd = 1000;
    account.positions.push({
        id: 'pos-1', symbol: 'BTCUSDT', side: 'long', qty: 20, entryPrice: 100,
        liquidationPrice: 0.4, stopLoss: 10, takeProfits: [], leverage: 1,
        marginUsd: 100, riskUsd: 0, entryFeeUsd: 0, openedAt: now,
        fundingPaidUsd: 0, lastFundingSlotMs: now, closedQty: 0,
    });
    storage.setItem(`paper_account_v1_${user}`, JSON.stringify(account));
    try {
        const broker = await import('../src/services/paper/PaperBrokerService');
        const outcome = await broker.evaluatePaperTick('BTCUSDT', {
            timestamp: now, price: 80, markPrice: 80, low: 80, high: 80,
            markPrices: { BTCUSDT: 80 },
        }, user);
        assert.equal(outcome.events.length, 0, 'no trade event fired');
        assert.equal(outcome.account.killSwitchActive, true, 'the 40% drawdown tripped the kill switch');
        const stored = JSON.parse(storage.getItem(`paper_account_v1_${user}`) ?? '{}');
        assert.equal(stored.killSwitchActive, true, 'and the guard state reached storage');
    } finally {
        storage.removeItem(`paper_account_v1_${user}`);
    }
});

test('a registration queued before init is drained, not re-buffered', async () => {
    const { OutcomeAutopilotService } = await import('../src/services/ui/OutcomeAutopilotService');
    const svc = OutcomeAutopilotService as unknown as {
        initialized: boolean;
        loadedUser: string | null;
        pendingRegisters: unknown[];
        registrations: Map<string, unknown>;
        register: (...args: unknown[]) => void;
        init: (username?: string) => Promise<void>;
        ensureLoop: () => void;
        runChecks: () => Promise<void>;
    };
    svc.initialized = false;
    svc.loadedUser = null;
    svc.pendingRegisters = [];
    // The registration must be REAL (so we can see it survive) but must not
    // start the price loop or the exchange-facing checks in a unit test.
    svc.ensureLoop = () => {};
    svc.runChecks = async () => {};
    try {
        svc.register('waveC2-msg-1', { direction: 'Long', confidence: 'Medium' }, 10);
        assert.equal(svc.pendingRegisters.length, 1, 'queued while uninitialized');
        await svc.init('waveC2-autopilot-user');
        assert.equal(svc.pendingRegisters.length, 0, 'the queue was drained, not re-buffered');
        assert.ok(svc.registrations.has('waveC2-msg-1'), 'and the registration stayed live');
    } finally {
        svc.initialized = false;
        svc.loadedUser = null;
        svc.pendingRegisters = [];
        svc.registrations.clear();
        delete (svc as { ensureLoop?: () => void }).ensureLoop;
        delete (svc as { runChecks?: () => Promise<void> }).runChecks;
    }
});

test('newest-first funding history is read oldest-first', async () => {
    const { fundingState } = await import('../src/services/market/derivativesCore');
    const oldestFirst = [0.0001, 0.0001, 0.0001, 0.0005, 0.0005, 0.0005];
    const rows = oldestFirst.map((rate, i) => ({ t: 1_000 + i, rate }));
    const prices = [{ t: 1, close: 100 }, { t: 2, close: 101 }, { t: 3, close: 102 }];
    const fromOldest = fundingState(rows, null, prices, null, 10_000);
    const fromNewest = fundingState([...rows].reverse(), null, prices, null, 10_000);
    assert.equal(fromNewest.drift, fromOldest.drift, 'the input order must not change the read');
    assert.ok((fromNewest.drift ?? 0) > 0, `rising funding is positive drift, got ${fromNewest.drift}`);
});

test('the Schaff Trend Cycle is a real oscillator, not a constant 0', async () => {
    const { schaffTrendCycle } = await import('../src/services/analysis/taLibrary');
    const bars = Array.from({ length: 120 }, (_, i) => {
        const close = 100 + i + Math.sin(i / 3) * 2;
        return { time: i * 60_000, open: close - 0.5, high: close + 1, low: close - 1, close, volume: 10 };
    });
    const stc = schaffTrendCycle(bars);
    assert.ok(stc > 0 && stc <= 100, `expected a real 0..100 reading, got ${stc}`);
});

test('symbol extraction matches whole tokens only', async () => {
    const { extractSymbolFromPrompt } = await import('../src/services/analysis/MarketDataService');
    assert.equal(extractSymbolFromPrompt('Analyze the METHOD in CANADA console'), null);
    assert.equal(extractSymbolFromPrompt('Check $ETH and SOLUSDT'), 'ETHUSDT');
    assert.equal(extractSymbolFromPrompt('SOLUSDT looks strong'), 'SOLUSDT');
    assert.equal(extractSymbolFromPrompt('BTC/USDT 4h'), 'BTCUSDT');
});

test('volume_profile anchor day is exactly the previous UTC day', async () => {
    const { volumeProfileDayWindow } = await import('../src/services/analysis/marketTools');
    const asof = Date.UTC(2026, 5, 15, 13, 30);
    const day = volumeProfileDayWindow('day', asof);
    assert.equal(day.start, Date.UTC(2026, 5, 14));
    assert.equal(day.end, Date.UTC(2026, 5, 15), 'today is excluded');
    assert.equal(day.label, 'previous_utc_day');
    const session = volumeProfileDayWindow('session', asof);
    assert.equal(session.end, asof);
    assert.equal(session.label, 'current_utc_day');
});

test('exchange-reading desk tools are marked marketRead', async () => {
    const { isMarketReadTool } = await import('../src/services/analysis/deskToolShared');
    for (const name of ['swing_structure', 'get_regime', 'volume_profile']) {
        assert.equal(isMarketReadTool(name), true, name);
    }
});

test('interactive drawings are filtered by the active timeframe', async () => {
    const { filterInteractiveDrawings } = await import('../src/services/trade/chartDeckCore');
    const drawings = [
        { id: 'on-15m', createdOnTf: '15m' },
        { id: 'on-1h', createdOnTf: '1h' },
        { id: 'always', persistAcrossTf: true, createdOnTf: '15m' },
    ];
    const ids = filterInteractiveDrawings({
        userDrawings: drawings,
        modelDrawings: [],
        visibilityScope: 'all',
        activeTf: '1h',
    }).map(d => d.id);
    assert.deepEqual(ids, ['on-1h', 'always'], 'a drawing the chart does not paint is not interactive');
});
