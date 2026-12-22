/**
 * paperDeskCore.test.ts — the Paper desk status parser
 * (`src/services/trade/paperDeskCore.ts`) and the card a parsed status renders
 * (`src/components/settings/PaperDeskCard.tsx` › `PaperDeskCardView`).
 *
 * Pins:
 *   1. a full `paper_desk.py status` + `generated_utc` fixture parses without
 *      inventing values (four curves, graduation, veto counterfactual, basket);
 *   2. every missing / non-numeric number stays `null` — never 0;
 *   3. garbage (non-status object, array, number, blank or malformed JSON text)
 *      returns null, never throws;
 *   4. a missing graduation check is `unknown`, not `pass`;
 *   5. the card renders the four curves, the days-live bar, the graduation
 *      check, the veto counterfactual, the basket and the generated time, and
 *      prints an em dash for a null number instead of 0.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
    PAPER_DESK_CURVE_IDS,
    parsePaperDeskStatus,
} from '../src/services/trade/paperDeskCore.ts';
import { PaperDeskCardView } from '../src/components/settings/PaperDeskCard.tsx';

/** The exact JSON `write_status_file` emits for a desk with two live days. */
const fullStatus = {
    initialized: true,
    engine: 'K2-CSMF-v2',
    curves: {
        pure_taker: {
            days: 2, latest_day_utc: '2026-12-21', equity: 0.997512, total_return_pct: -0.249,
            sharpe: null, max_dd_pct: -0.512, btc_beta: 0.051, cum_price_pnl_pct: -0.12,
            cum_fund_pnl_pct: 0.03, cum_fee_pnl_pct: -0.11, cum_slippage_pnl_pct: -0.04,
            avg_daily_turnover: 0.63, max_abs_net_exposure: 0.0,
        },
        maker_sim: {
            days: 2, latest_day_utc: '2026-12-21', equity: 0.99901, total_return_pct: -0.099,
            sharpe: null, max_dd_pct: -0.301, btc_beta: 0.049, max_abs_net_exposure: 0.0,
        },
        cloud_veto: {
            days: 2, latest_day_utc: '2026-12-21', equity: 1.03512, total_return_pct: 3.512,
            sharpe: null, max_dd_pct: 0.0, btc_beta: 0.012, max_abs_net_exposure: 0.0,
        },
        v3_overlay: {
            days: 1, latest_day_utc: '2026-12-21', equity: 1.000412, total_return_pct: 0.041,
            sharpe: null, max_dd_pct: 0.0, btc_beta: null, max_abs_net_exposure: 0.0,
        },
    },
    execution_telemetry: {
        taker_trades_count: 12, avg_taker_slippage_bps: 2.0, maker_trades_count: 12, maker_fill_rate: 1.0,
    },
    veto_audit: {
        total_vetoes: 2, evaluated_1d: 1, evaluated_7d: 0,
        value_saved_1d_pct: 3.75, value_saved_7d_pct: 0.0, recent_vetoes: [],
    },
    graduation_gate: {
        days_live: 2, target_days: 60, days_ok: false,
        unhedged_violations: 0, slippage_within_5bps: true,
        avg_taker_slippage_bps: 2.0, modeled_slippage_bps: 2.0,
        btc_beta_ok: true, cloud_veto_value_saved_1d_pct: 3.75,
        cloud_veto_value_saved_7d_pct: 0.0, ready_for_small_live_capital: false,
    },
    active_positions: {
        pure_taker: [
            { symbol: 'AAAUSDT', weight: 0.15, entry_px: 100.0, entry_day_utc: '2026-12-20', last_mark_px: 100.0 },
            { symbol: 'CCCUSDT', weight: 0.2, entry_px: 10.0, entry_day_utc: '2026-12-20', last_mark_px: 10.0 },
            { symbol: 'DDDUSDT', weight: -0.2, entry_px: 20.0, entry_day_utc: '2026-12-20', last_mark_px: 20.0 },
            { symbol: 'FFFUSDT', weight: -0.15, entry_px: 80.0, entry_day_utc: '2026-12-20', last_mark_px: 80.0 },
        ],
        maker_sim: [],
        cloud_veto: [],
        v3_overlay: [],
    },
    generated_utc: '2026-12-21T00:35:12Z',
};

test('a full status fixture parses every curve, the graduation gate, the veto audit and the basket', () => {
    const model = parsePaperDeskStatus(fullStatus);
    assert.ok(model, 'fixture must parse');
    assert.equal(model.initialized, true);
    assert.equal(model.engine, 'K2-CSMF-v2');
    assert.equal(model.generatedUtc, '2026-12-21T00:35:12Z');

    assert.deepEqual(model.curves.map(c => c.id), [...PAPER_DESK_CURVE_IDS]);
    const taker = model.curves[0];
    assert.equal(taker.days, 2);
    assert.equal(taker.equity, 0.997512);
    assert.equal(taker.totalReturnPct, -0.249);
    assert.equal(taker.maxDrawdownPct, -0.512);
    assert.equal(taker.sharpe, null, 'a null sharpe stays null');
    const overlay = model.curves[3];
    assert.equal(overlay.label, 'V3 overlay');
    assert.equal(overlay.days, 1);
    assert.equal(overlay.btcBeta, null);

    const g = model.graduation;
    assert.equal(g.daysLive, 2);
    assert.equal(g.targetDays, 60);
    assert.ok(g.daysProgress !== null && Math.abs(g.daysProgress - 2 / 60) < 1e-12);
    assert.equal(g.daysOk, false);
    assert.equal(g.unhedgedViolations, 0);
    assert.deepEqual(g.checks.map(c => [c.id, c.state]), [
        ['days', 'fail'], ['hedge', 'pass'], ['slippage', 'pass'], ['btc_beta', 'pass'],
    ]);
    assert.equal(g.readyForSmallLiveCapital, false);

    assert.equal(model.veto.totalVetoes, 2);
    assert.equal(model.veto.valueSaved1dPct, 3.75);
    assert.equal(model.veto.valueSaved7dPct, null, 'nothing measured at 7d yet, so the writer\'s 0.0 is not a result');

    assert.equal(model.basket.curve, 'pure_taker');
    assert.deepEqual(model.basket.longs.map(l => l.symbol), ['CCCUSDT', 'AAAUSDT']);
    assert.deepEqual(model.basket.shorts.map(l => l.symbol), ['DDDUSDT', 'FFFUSDT']);
});

test('missing numbers stay null and are never turned into 0', () => {
    const model = parsePaperDeskStatus({
        initialized: true,
        curves: { pure_taker: { days: 3 } },
        graduation_gate: { days_live: 3 },
        generated_utc: '2026-12-21T00:35:12Z',
    });
    assert.ok(model);
    const taker = model.curves[0];
    assert.equal(taker.days, 3);
    assert.equal(taker.equity, null);
    assert.equal(taker.totalReturnPct, null);
    assert.equal(taker.maxDrawdownPct, null);
    assert.equal(taker.btcBeta, null);
    for (const curve of model.curves.slice(1)) {
        assert.equal(curve.equity, null);
        assert.equal(curve.days, null);
        assert.equal(curve.totalReturnPct, null);
        assert.equal(curve.maxDrawdownPct, null);
    }
    // A string where a number belongs is not a number.
    const weird = parsePaperDeskStatus({
        initialized: true,
        curves: { pure_taker: { equity: '1.0', total_return_pct: null, max_dd_pct: true, days: 2 } },
        graduation_gate: { target_days: 60 },
    });
    assert.ok(weird);
    assert.equal(weird.curves[0].equity, null);
    assert.equal(weird.curves[0].totalReturnPct, null);
    assert.equal(weird.curves[0].maxDrawdownPct, null);
    assert.equal(weird.curves[0].sharpe, null);

    // Missing graduation fields: days_live stays null, progress is null, checks are unknown.
    const g = weird.graduation;
    assert.equal(g.daysLive, null);
    assert.equal(g.daysProgress, null);
    assert.equal(g.targetDays, 60);
    assert.equal(g.avgTakerSlippageBps, null);
    assert.equal(g.modeledSlippageBps, null);
    assert.equal(g.unhedgedViolations, null);
    assert.equal(g.readyForSmallLiveCapital, null);
    assert.deepEqual(g.checks.map(c => c.state), ['unknown', 'unknown', 'unknown', 'unknown']);
    assert.equal(weird.veto.valueSaved1dPct, null);
    assert.equal(weird.veto.totalVetoes, null);
    assert.deepEqual(weird.basket.longs, []);
    assert.deepEqual(weird.basket.shorts, []);
    assert.equal(weird.basket.curve, null);
    assert.equal(weird.generatedUtc, null);
});

test('garbage input returns null and never throws', () => {
    const garbage: unknown[] = [
        null,
        undefined,
        0,
        42,
        true,
        'not json',
        '',
        '   ',
        '[]',
        '123',
        [],
        [{ initialized: true }],
        {},
        { hello: 'world' },
        { curves: 'not an object' },
        () => undefined,
    ];
    for (const input of garbage) {
        assert.equal(parsePaperDeskStatus(input), null, `expected null for ${String(input)}`);
    }
    // The same value as JSON text parses exactly like the value.
    assert.deepEqual(parsePaperDeskStatus(JSON.stringify(fullStatus)), parsePaperDeskStatus(fullStatus));
});

test('the uninitialised status still parses and keeps its message', () => {
    const model = parsePaperDeskStatus({
        initialized: false,
        db_path: 'quant/state/paper_desk.sqlite',
        message: 'Paper desk has not recorded a rebalance yet.',
        generated_utc: '2026-12-21T00:35:12Z',
    });
    assert.ok(model);
    assert.equal(model.initialized, false);
    assert.match(model.message ?? '', /not recorded a rebalance/);
    assert.deepEqual(model.curves.map(c => c.equity), [null, null, null, null]);
});

test('the card view renders the curves, the days bar, the graduation checks, the veto line, the basket and the generated time', () => {
    const model = parsePaperDeskStatus(fullStatus);
    assert.ok(model);
    const html = renderToStaticMarkup(React.createElement(PaperDeskCardView, { model }));

    assert.ok(html.includes('data-testid="paper-desk-card"'));
    assert.ok(html.includes('Paper results only'));
    for (const id of PAPER_DESK_CURVE_IDS) {
        assert.ok(html.includes(`data-testid="paper-desk-curve-${id}"`), `missing curve row ${id}`);
    }
    assert.ok(html.includes('data-testid="paper-desk-graduation"'));
    assert.ok(html.includes('data-testid="paper-desk-graduation-days"'));
    assert.ok(html.includes('data-testid="paper-desk-days-live"'));
    assert.ok(html.includes('role="progressbar"'));
    assert.ok(html.includes('2 of 60'));
    assert.ok(html.includes('paper-desk-curve-pure_taker'));
    assert.ok(html.includes('0.9975'), 'equity is printed rounded to 4 decimals');
    assert.ok(html.includes('-0.25%'), 'return keeps its sign and 2 decimals');
    assert.ok(html.includes('Pass'));
    assert.ok(html.includes('Fail'));
    assert.ok(html.includes('Cloud veto counterfactual'));
    assert.ok(html.includes('+3.75%'));
    assert.ok(html.includes('CCCUSDT'));
    assert.ok(html.includes('DDDUSDT'));
    assert.ok(html.includes('2026-12-21T00:35:12Z'), 'raw generated time is in the title');
});

test('the card view prints an em dash for a null number, never 0', () => {
    const model = parsePaperDeskStatus({
        initialized: true,
        curves: { pure_taker: { days: 1 } },
        graduation_gate: { days_live: 1 },
        generated_utc: '2026-12-21T00:35:12Z',
    });
    assert.ok(model);
    const html = renderToStaticMarkup(React.createElement(PaperDeskCardView, { model }));
    assert.ok(html.includes('equity —'));
    assert.ok(html.includes('return —'));
    assert.ok(html.includes('max DD —'));
    assert.ok(html.includes('1 of 60'));
    assert.ok(!html.includes('equity 0.0000'));
    assert.ok(!html.includes('return +0.00%'));
    assert.ok(!html.includes('0 vetoes'), 'a missing veto count is not printed as 0');
    assert.ok(html.includes('Unknown'), 'missing graduation checks read unknown, not pass');
    assert.ok(html.includes('No open positions recorded.'));
});

test('the writer\'s "no data yet" placeholders are not shown as results', () => {
    // `get_desk_status` never omits a key: with nothing measured it writes 0.0 / true / equity 1.0.
    const model = parsePaperDeskStatus({
        ...fullStatus,
        curves: {
            ...fullStatus.curves,
            pure_taker: { ...fullStatus.curves.pure_taker, btc_beta: null },
            v3_overlay: { days: 0, equity: 1.0, total_return_pct: 0.0, sharpe: null, max_dd_pct: 0.0, btc_beta: null },
        },
        execution_telemetry: { ...fullStatus.execution_telemetry, taker_trades_count: 0, avg_taker_slippage_bps: 0.0 },
        veto_audit: { total_vetoes: 0, evaluated_1d: 0, evaluated_7d: 0, value_saved_1d_pct: 0.0, value_saved_7d_pct: 0.0 },
        graduation_gate: { ...fullStatus.graduation_gate, btc_beta_ok: true, slippage_within_5bps: true, avg_taker_slippage_bps: 0.0 },
    });
    assert.ok(model);
    const overlay = model.curves[3];
    assert.equal(overlay.days, 0);
    assert.deepEqual([overlay.equity, overlay.totalReturnPct, overlay.maxDrawdownPct], [null, null, null]);
    const states = Object.fromEntries(model.graduation.checks.map(c => [c.id, c.state]));
    assert.equal(states.btc_beta, 'unknown', 'no beta measured is not a pass');
    assert.equal(states.slippage, 'unknown', 'no fills is not a pass');
    assert.equal(model.graduation.avgTakerSlippageBps, null);
    assert.equal(model.veto.valueSaved1dPct, null);
    assert.equal(model.veto.valueSaved7dPct, null);

    const empty = parsePaperDeskStatus({ ...fullStatus, graduation_gate: { ...fullStatus.graduation_gate, days_live: 0 } });
    assert.equal(empty?.graduation.checks.find(c => c.id === 'hedge')?.state, 'unknown', 'no days is not a hedge pass');
});

test('the veto line says nothing is measured instead of printing two dashes', () => {
    const line = (veto_audit: unknown): string => {
        const model = parsePaperDeskStatus({ ...fullStatus, veto_audit });
        assert.ok(model);
        return renderToStaticMarkup(React.createElement(PaperDeskCardView, { model }))
            .match(/data-testid="paper-desk-veto">([^<]*)</)?.[1] ?? '';
    };
    assert.equal(line({ total_vetoes: 0, evaluated_1d: 0, evaluated_7d: 0, value_saved_1d_pct: 0, value_saved_7d_pct: 0 }),
        'Cloud veto counterfactual: nothing measured yet (0 vetoes recorded).');
    assert.equal(line({ total_vetoes: 2, evaluated_1d: 1, evaluated_7d: 0, value_saved_1d_pct: 3.75, value_saved_7d_pct: 0 }),
        'Cloud veto counterfactual: +3.75% saved over 1 day (1 of 2 vetoes measured). Positive means the veto avoided a loss.');
});

test('a check with no sample count at all is unknown, never a pass', () => {
    const { graduation } = parsePaperDeskStatus({
        ...fullStatus,
        execution_telemetry: undefined,
        graduation_gate: { avg_taker_slippage_bps: 0, slippage_within_5bps: true, unhedged_violations: 0 },
    })!;
    const state = Object.fromEntries(graduation.checks.map(c => [c.id, c.state]));
    assert.equal(state.slippage, 'unknown');
    assert.equal(state.hedge, 'unknown');
});
