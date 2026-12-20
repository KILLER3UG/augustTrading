/**
 * Signal-trust regressions (offline: no network, no provider).
 *
 * O-26 — an untriggered setup's ENTRY has a window even when the model stated
 *        none, so the autopilot writes ENTRY_NOT_HIT and the accuracy
 *        denominator counts setups that never fired. A position whose entry
 *        fired is NOT closed by that default window.
 * O-23 — a fixed risk amount sizes the ticket from the stop distance, with or
 *        without equity; nothing configured still fails closed.
 * O-24 — the default leverage is the trader's setting (10×), not 100×.
 *
 * Shims are module-scope because `test:fast` shares one process; anything a
 * test mutates is restored in a finally.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

installStorageShim();
installWindowShim();

const levels = await import('../src/services/trade/tradePlanLevels');
const sizing = await import('../src/utils/ticketSize');
const settings = await import('../src/utils/harnessSettings');

const HOUR = 3_600_000;

// ─── O-26: the entry window ───────────────────────────────────────────────────

test('O-26: the entry window falls back to the plan rule when the model stated none', () => {
    const t0 = '2026-12-01T00:00:00.000Z';
    const start = Date.parse(t0);
    assert.equal(levels.entryWindowEndsAt(t0), start + 24 * HOUR, 'no stated window → the 24 h default');
    assert.equal(levels.entryWindowEndsAt(t0, undefined, '15m'), start + 6 * HOUR, 'the same timeframe rule as the plan watch');
    assert.equal(levels.entryWindowEndsAt(t0, 90), start + 90 * 60_000, 'a stated window wins');
    assert.equal(levels.entryWindowEndsAt(t0, 0), start + 24 * HOUR, 'a zero window is not a window');
    assert.equal(levels.entryWindowEndsAt(t0, -5), start + 24 * HOUR, 'nor is a negative one');
    assert.equal(levels.entryWindowEndsAt(undefined), null, 'no creation time → nothing to count from');
    assert.equal(levels.entryWindowEndsAt('not a date'), null);
});

test('O-26: the autopilot closes an untriggered entry by default, but never a live position', async () => {
    const { OutcomeAutopilotService } = await import('../src/services/ui/OutcomeAutopilotService');
    const svc = OutcomeAutopilotService as unknown as {
        isEntryWindowClosed: (a: object, registeredAt: string) => boolean;
        isExpired: (a: object) => boolean;
    };
    const old = new Date(Date.now() - 25 * HOUR).toISOString();
    const fresh = new Date(Date.now() - 1 * HOUR).toISOString();
    const noWindow = { direction: 'Long', createdAt: old };

    assert.equal(svc.isEntryWindowClosed(noWindow, old), true,
        'a 25 h-old setup with no stated window is past its entry window → ENTRY_NOT_HIT');
    assert.equal(svc.isEntryWindowClosed({ direction: 'Long', createdAt: fresh }, fresh), false,
        'a 1 h-old setup is still live');
    assert.equal(svc.isEntryWindowClosed({ direction: 'Long', createdAt: old, validityDurationMinutes: 48 * 60 }, old), false,
        'the model\'s longer stated window still wins');
    assert.equal(svc.isEntryWindowClosed({ direction: 'Long' }, old), true,
        'no createdAt → counted from registration');
    assert.equal(svc.isExpired(noWindow), false,
        'the open-position check does NOT inherit the default — a filled setup keeps being watched');
});

// ─── O-23: position size from a fixed risk amount ─────────────────────────────

const analysis = (extra: Record<string, unknown> = {}) => ({
    direction: 'Long',
    confidence: 'High',
    coinName: 'BTCUSDT',
    entryPoints: [{ price: '100' }],
    stopLoss: '98',
    ...extra,
}) as unknown as Parameters<typeof sizing.computeContractSize>[0];

test('O-23: a fixed risk amount sizes the ticket from the stop distance with no equity', () => {
    const t = sizing.computeContractSize(analysis(), 0, 10, 1, [], 50);
    // $50 at a 2 % stop on a $100 entry: 50 / (100 × 0.02) = 25 units, $2,500 notional.
    assert.equal(t.label, 'full');
    assert.equal(t.riskUsd, 50);
    assert.ok(t.qty !== null && Math.abs(t.qty - 25) < 1e-9, `qty ${t.qty}`);
    assert.ok(Math.abs(t.notionalUsd - 2500) < 1e-6);
    assert.equal(t.riskAmountUsd, 50);
    assert.equal(sizing.hasSizingBasis(t), true);
    assert.match(t.line, /25\.000 BTC · \$50 risk/);
    assert.ok(t.adjustments.some(a => /\$250 margin at 10x/.test(a.label)), 'names the margin it needs');
});

test('O-23: nothing configured still fails closed', () => {
    const t = sizing.computeContractSize(analysis(), 0, 10, 1, [], 0);
    assert.equal(t.reason, sizing.EQUITY_NOT_SET);
    assert.equal(t.qty, null);
    assert.equal(sizing.hasSizingBasis(t), false);
});

test('O-23: the fixed amount replaces the risk % and the ticket fraction still applies', () => {
    const full = sizing.computeContractSize(analysis(), 10_000, 10, 1, [], 40);
    assert.equal(full.riskUsd, 40, 'not 1 % of $10k');
    const half = sizing.computeContractSize(analysis({ originalConfidence: 'High', confidence: 'Medium' }), 10_000, 10, 1, [], 40);
    assert.equal(half.label, 'half');
    assert.equal(half.riskUsd, 20, 'a downgrade halves the fixed amount too');
    const vetoed = sizing.computeContractSize(analysis({ riskVeto: 'blocked' }), 0, 10, 1, [], 40);
    assert.equal(vetoed.label, 'none');
    assert.equal(vetoed.qty, null, 'a veto is never sized up by a fixed amount');
});

test('O-23: with equity set, the leverage cap still clamps a fixed-amount ticket', () => {
    // $100 at a 0.1 % stop needs $100,000 notional; $1,000 × 10× allows $10,000.
    const t = sizing.computeContractSize(analysis({ stopLoss: '99.9' }), 1_000, 10, 1, [], 100);
    assert.ok(Math.abs(t.notionalUsd - 10_000) < 1e-6);
    assert.ok(t.riskUsd < 100, 'effective risk is what fits');
    assert.ok(t.adjustments.some(a => /Leverage cap/.test(a.label)));
});

test('O-23: the percent path is unchanged when no fixed amount is set', () => {
    const t = sizing.computeContractSize(analysis(), 10_000, 10, 1);
    assert.equal(t.riskUsd, 100);
    assert.equal(t.riskAmountUsd, 0);
});

// ─── Settings: the risk amount and the leverage default ──────────────────────

test('O-23/O-24: the risk amount and leverage are stored settings with sane defaults', () => {
    const key = 'harness_settings_v1';
    const before = localStorage.getItem(key);
    try {
        localStorage.removeItem(key);
        const d = settings.getHarnessSettings();
        assert.equal(d.riskAmountUsd, 0, 'unset by default — the risk % rules');
        assert.equal(d.defaultLeverage, 10, 'not the old 100×');

        localStorage.setItem(key, JSON.stringify({ riskAmountUsd: -5 }));
        assert.equal(settings.getHarnessSettings().riskAmountUsd, 0, 'a negative amount is not set');
        localStorage.setItem(key, JSON.stringify({ riskAmountUsd: 5_000_000 }));
        assert.equal(settings.getHarnessSettings().riskAmountUsd, 100_000, 'capped');

        settings.saveHarnessSettings({ riskAmountUsd: 75, defaultLeverage: 5 });
        const s = settings.getHarnessSettings();
        assert.equal(s.riskAmountUsd, 75);
        assert.equal(s.defaultLeverage, 5);
    } finally {
        if (before === null) localStorage.removeItem(key); else localStorage.setItem(key, before);
    }
});

// ─── O-170: unified sizing between present_trade receipt and proposal card ──

test('O-170: computeTradeMath and proposedTicketSize agree on fixed riskAmountUsd and equity basis', async () => {
    const { resolveProposalSizingInputs } = await import('../src/services/trade/equityBaseCore');
    const { computeTradeMath } = await import('../src/services/market/tradeMathCore');
    const { proposedTicketSize } = await import('../src/services/trade/proposedTrade');

    const resolved = resolveProposalSizingInputs({
        paperTicket: true,
        manualEquityUsd: 0,
        paperEquityUsd: 10_000,
        settingsRiskPercent: 1,
        settingsRiskAmountUsd: 75,
        paperRiskPercent: 2,
        leverage: 10,
    });
    assert.equal(resolved.equityBasis.kind, 'paper_account');
    assert.equal(resolved.riskAmountUsd, 75, 'fixed dollar risk applies consistently on paper tickets too');

    const math = computeTradeMath({
        direction: 'Long',
        entry: 100,
        stopLoss: 95,
        takeProfits: [115],
        equityUsd: resolved.equityUsd,
        riskPercent: resolved.riskPercent,
        riskAmountUsd: resolved.riskAmountUsd,
        leverage: resolved.leverage,
    }, []);
    const card = proposedTicketSize(
        { symbol: 'BTCUSDT', direction: 'Long', entry: 100, stopLoss: 95, takeProfits: [115], simulated: true },
        resolved.equityUsd,
        resolved.leverage,
        resolved.riskPercent,
        resolved.riskAmountUsd,
    );
    assert.equal(math?.sizing.available, true);
    assert.equal(math?.sizing.riskUsd, card.riskUsd, 'receipt and card quote the same dollar risk');
    assert.equal(math?.sizing.qty, card.qty, 'receipt and card quote the same contract quantity');

    // Fixed risk works even with equity unset (parity with ticketSize).
    const noEq = computeTradeMath({
        direction: 'Long',
        entry: 100,
        stopLoss: 95,
        takeProfits: [115],
        equityUsd: 0,
        riskAmountUsd: 50,
        leverage: 10,
    }, []);
    assert.equal(noEq?.sizing.available, true);
    assert.equal(noEq?.sizing.riskUsd, 50);
    assert.equal(noEq?.sizing.qty, 10);
    assert.equal(noEq?.sizing.leverageNeeded, undefined);
});
