/**
 * amtVisualCore.test.ts — the AMT Auction Audit inline visual card's pure
 * parser (`src/services/trade/amtVisualCore.ts`) and its dispatch through
 * `parseToolVisualsFromPayloads`.
 *
 * Pins:
 *   1. a full HANDOFF D1 schema fixture parses without inventing values;
 *   2. null feeds stay null and are named in `missingFeeds`;
 *   3. malformed JSON (and missing core fields) -> null, never a throw;
 *   4. value-bar fractions stay inside [0,1] and stay ordered
 *      val <= poc <= vah, across discount / equilibrium / premium prices;
 *   5. the four fixed scenario branches and their deterministic activation;
 *   6. both tool names route through `parseToolVisualsFromPayloads`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
    AMT_SCENARIO_ORDER,
    deriveAmtAction,
    deriveAmtScenarios,
    isAmtToolPayloadName,
    parseAmtVisual,
    type AmtVisualModel,
} from '../src/services/trade/amtVisualCore.ts';
import { parseToolVisualsFromPayloads } from '../src/services/trade/toolVisualCore.ts';
import { AmtAuditVisualBody } from '../src/components/trade/panels/AmtAuditCard';
import ToolVisualCard from '../src/components/trade/panels/ToolVisualCard';

/** The exact schema from HANDOFF.md §D1 (plus `action` / `missing_feeds`). */
const handoffSnapshot = {
    asset: 'SOLUSDT',
    market_cap_tier: 'large_cap',
    session: 'new_york',
    timeframe_pair: '30m_setup_15m_trigger',
    htf_structure: 'range',
    prior_trend: 'downtrend_4h',
    va_overlap_pct: 78.0,
    price: 146.8,
    levels: { vah: 149.8, poc: 146.2, val: 142.5, swing_high: 151.0, weekly_pivot: 145.9 },
    zone: 'discount',
    next_lvn_zone: [147.0, 149.1],
    next_hvn_level: 150.2,
    event: 'val_sweep_reclaimed',
    vsa_tier: 'average',
    delta_sign: 'positive',
    effort_result: 'absorption',
    move_classification: 'pullback',
    entry_gate_step1_anomaly: true,
    entry_gate_step2_confirm: false,
    distance_from_val_atr: 1.9,
    btc_state: 'healthy_pullback_complete',
    coin_vs_btc_rs: 'outperforming',
    btc_dominance_pct: null,
    btc_dominance_trend: null,
    total_mcap_trend: null,
    liquidation_imbalance: null,
    streak_state: { consecutive_wins: 0, consecutive_losses: 0 },
    missing_feeds: ['btc_dominance_pct', 'btc_dominance_trend', 'total_mcap_trend', 'liquidation_imbalance'],
    action: 'WATCH',
};

const fullSnapshot = {
    ...handoffSnapshot,
    action: 'LONG_SETUP',
    entry_gate_step2_confirm: true,
    btc_dominance_pct: 54.2,
    btc_dominance_trend: 'falling',
    total_mcap_trend: 'rising',
    liquidation_imbalance: 0.12,
    missing_feeds: [],
};

const mustParse = (text: string, label = 'fixture'): AmtVisualModel => {
    const model = parseAmtVisual('tc-amt-1', text);
    assert.ok(model, `${label} should parse`);
    return model;
};

describe('amtVisualCore — parseAmtVisual', () => {
    it('parses the full HANDOFF-schema fixture verbatim, with no invented values', () => {
        const m = mustParse(JSON.stringify(handoffSnapshot));
        assert.equal(m.kind, 'amt_snapshot');
        assert.equal(m.toolCallId, 'tc-amt-1');
        assert.equal(m.symbol, 'SOLUSDT');
        assert.equal(m.session, 'new_york');
        assert.equal(m.action, 'WATCH');
        assert.equal(m.zone, 'discount');
        assert.deepEqual(m.levels, { val: 142.5, poc: 146.2, vah: 149.8 });
        assert.equal(m.price, 146.8);
        assert.equal(m.hvn, 150.2);
        assert.deepEqual(m.lvnZone, [147.0, 149.1]);
        assert.equal(m.effortResult, 'absorption');
        assert.equal(m.vsaTier, 'average');
        assert.equal(m.deltaSign, 'positive');
        assert.equal(m.step1, true);
        assert.equal(m.step2, false);
        assert.equal(m.distanceFromValAtr, 1.9);
        assert.equal(m.btcState, 'healthy_pullback_complete');
        assert.equal(m.coinVsBtcRs, 'outperforming');
        assert.deepEqual(m.streak, { consecutiveWins: 0, consecutiveLosses: 0 });
        assert.equal(m.rawText, JSON.stringify(handoffSnapshot));
        assert.equal(m.action, 'WATCH', 'a valid payload action is trusted, never recomputed');
    });

    it('keeps null feeds null and names them in missingFeeds', () => {
        const m = mustParse(JSON.stringify(handoffSnapshot));
        assert.equal(m.btcDominancePct, null);
        assert.equal(m.btcDominanceTrend, null);
        assert.equal(m.totalMcapTrend, null);
        assert.equal(m.liquidationImbalance, null);
        assert.equal(m.dominanceLegWait, true);
        for (const feed of ['btc_dominance_pct', 'btc_dominance_trend', 'total_mcap_trend', 'liquidation_imbalance']) {
            assert.ok(m.missingFeeds.includes(feed), `missingFeeds should name ${feed}`);
        }
    });

    it('names null feeds as missing even when the payload omits missing_feeds', () => {
        const { missing_feeds: _omit, ...withoutList } = handoffSnapshot;
        const m = mustParse(JSON.stringify(withoutList), 'no missing_feeds key');
        assert.deepEqual(
            m.missingFeeds,
            ['btc_dominance_pct', 'btc_dominance_trend', 'total_mcap_trend', 'liquidation_imbalance'],
        );
    });

    it('reports no missing feeds and no dominance wait when every feed is present', () => {
        const m = mustParse(JSON.stringify(fullSnapshot), 'full');
        assert.deepEqual(m.missingFeeds, []);
        assert.equal(m.btcDominancePct, 54.2);
        assert.equal(m.btcDominanceTrend, 'falling');
        assert.equal(m.totalMcapTrend, 'rising');
        assert.equal(m.liquidationImbalance, 0.12);
        assert.equal(m.dominanceLegWait, false);
    });

    it('returns null on malformed JSON, non-object JSON and missing core fields', () => {
        assert.equal(parseAmtVisual('tc-1', ''), null);
        assert.equal(parseAmtVisual('tc-1', '   '), null);
        assert.equal(parseAmtVisual('tc-1', '{not json'), null);
        assert.equal(parseAmtVisual('tc-1', '{"asset":"SOLUSDT",'), null);
        assert.equal(parseAmtVisual('tc-1', '[1,2,3]'), null);
        assert.equal(parseAmtVisual('tc-1', '"just a string"'), null);
        const noSymbol = { ...handoffSnapshot, asset: undefined };
        assert.equal(parseAmtVisual('tc-1', JSON.stringify(noSymbol)), null);
        const noPrice = { ...handoffSnapshot, price: null };
        assert.equal(parseAmtVisual('tc-1', JSON.stringify(noPrice)), null);
        const noLevels = { ...handoffSnapshot, levels: undefined };
        assert.equal(parseAmtVisual('tc-1', JSON.stringify(noLevels)), null);
        const valAboveVah = { ...handoffSnapshot, levels: { val: 151, poc: 152, vah: 149.8 } };
        assert.equal(parseAmtVisual('tc-1', JSON.stringify(valAboveVah)), null);
        const valAbovePoc = { ...handoffSnapshot, levels: { val: 147, poc: 146.2, vah: 149.8 } };
        assert.equal(parseAmtVisual('tc-1', JSON.stringify(valAbovePoc)), null);
    });

    it('leaves optional fields null when absent instead of inventing them', () => {
        const minimal = {
            asset: 'SOLUSDT',
            price: 146.8,
            levels: { val: 142.5, poc: 146.2, vah: 149.8 },
        };
        const m = mustParse(JSON.stringify(minimal), 'minimal');
        assert.equal(m.session, null);
        assert.equal(m.zone, null);
        assert.equal(m.hvn, null);
        assert.equal(m.lvnZone, null);
        assert.equal(m.effortResult, null);
        assert.equal(m.vsaTier, null);
        assert.equal(m.deltaSign, null);
        assert.equal(m.step1, null);
        assert.equal(m.step2, null);
        assert.equal(m.distanceFromValAtr, null);
        assert.equal(m.btcState, null);
        assert.equal(m.coinVsBtcRs, null);
        assert.equal(m.streak, null);
        assert.equal(m.event, null);
        assert.equal(m.action, 'WAIT', 'no action, no gate flags -> WAIT');
        assert.equal(m.missingFeeds.length, 4);
    });

    it('prefers a well-formed payload scenarios array and falls back when it is partial', () => {
        const custom = {
            ...handoffSnapshot,
            scenarios: AMT_SCENARIO_ORDER.map(id => ({
                id,
                label: `Custom ${id}`,
                rule: `Rule for ${id}`,
            })),
        };
        const m = mustParse(JSON.stringify(custom), 'custom scenarios');
        assert.equal(m.scenarios.length, 4);
        for (const id of AMT_SCENARIO_ORDER) {
            const s = m.scenarios.find(x => x.id === id);
            assert.ok(s);
            assert.equal(s.label, `Custom ${id}`);
            assert.equal(s.rule, `Rule for ${id}`);
        }
        // Partial array: ignored, fixed defaults win.
        const partial = {
            ...handoffSnapshot,
            scenarios: [{ id: 'shakeout', label: 'Only one', rule: 'partial' }],
        };
        const fallback = mustParse(JSON.stringify(partial), 'partial scenarios');
        assert.equal(fallback.scenarios.length, 4);
        assert.notEqual(fallback.scenarios.find(s => s.id === 'shakeout')?.rule, 'partial');
        assert.ok(fallback.scenarios.find(s => s.id === 'hvn_chop')?.rule.length);
    });

    it('builds the value-bar fractions inside [0,1] and ordered val <= poc <= vah', () => {
        const cases = [
            handoffSnapshot, // price inside the value area
            { ...handoffSnapshot, price: 141.0, zone: 'discount' }, // price below VAL
            { ...handoffSnapshot, price: 154.0, zone: 'premium' }, // price above VAH
        ];
        for (const snap of cases) {
            const m = mustParse(JSON.stringify(snap));
            const vb = m.valueBar;
            const plotted = [
                snap.levels.val, snap.levels.poc, snap.levels.vah, snap.price,
                snap.next_hvn_level, ...snap.next_lvn_zone,
            ];
            assert.equal(vb.min, Math.min(...plotted), 'min spans val/poc/vah/price/hvn/lvn edges');
            assert.equal(vb.max, Math.max(...plotted), 'max spans val/poc/vah/price/hvn/lvn edges');
            for (const key of ['valFrac', 'pocFrac', 'vahFrac', 'priceFrac'] as const) {
                const v = vb[key];
                assert.ok(v >= 0 && v <= 1, `${key} should be within [0,1], got ${v}`);
            }
            if (vb.hvnFrac !== null) assert.ok(vb.hvnFrac >= 0 && vb.hvnFrac <= 1);
            if (vb.lvnStartFrac !== null) assert.ok(vb.lvnStartFrac >= 0 && vb.lvnStartFrac <= 1);
            if (vb.lvnEndFrac !== null) assert.ok(vb.lvnEndFrac >= 0 && vb.lvnEndFrac <= 1);
            assert.ok(vb.valFrac <= vb.pocFrac + 1e-9, 'val <= poc');
            assert.ok(vb.pocFrac <= vb.vahFrac + 1e-9, 'poc <= vah');
        }
        // Price below VAL pins the range bottom to price, so VAL sits to the right.
        const below = mustParse(JSON.stringify({ ...handoffSnapshot, price: 141.0 }));
        assert.equal(below.valueBar.priceFrac, 0);
        assert.ok(below.valueBar.valFrac > 0);
        // Price above VAH: the price is the new bar top; VAH stays inside.
        const above = mustParse(JSON.stringify({ ...handoffSnapshot, price: 154.0 }));
        assert.equal(above.valueBar.priceFrac, 1);
        assert.ok(above.valueBar.vahFrac < 1);
    });

    it('widens the bar to include an HVN above VAH instead of clamping it to the edge', () => {
        // HANDOFF example: VAH 149.8, next_hvn_level 150.2, next_lvn_zone [147.0, 149.1].
        const m = mustParse(JSON.stringify(handoffSnapshot));
        const vb = m.valueBar;
        assert.equal(vb.max, 150.2, 'the HVN above VAH is the bar top');
        assert.equal(vb.min, 142.5);
        assert.equal(vb.hvnFrac, 1, 'the HVN sits at the right edge of the widened bar');
        assert.ok((vb.hvnFrac ?? NaN) > vb.vahFrac, 'VAH stays inside, to the left of the HVN');
        assert.ok(vb.vahFrac > vb.pocFrac && vb.pocFrac > vb.valFrac);
        const lvnStartFrac = vb.lvnStartFrac ?? NaN;
        const lvnEndFrac = vb.lvnEndFrac ?? NaN;
        assert.ok(lvnStartFrac > vb.valFrac && lvnEndFrac < vb.vahFrac, 'LVN zone is exact, not clamped');
        // An LVN zone above VAH also widens the bar.
        const lvnHigh = mustParse(JSON.stringify({
            ...handoffSnapshot,
            next_hvn_level: 152.0,
            next_lvn_zone: [151.0, 153.0],
        }));
        assert.equal(lvnHigh.valueBar.max, 153.0);
        assert.equal(lvnHigh.valueBar.lvnEndFrac, 1);
        assert.ok((lvnHigh.valueBar.lvnStartFrac ?? NaN) < 1);
        // An HVN below VAL widens the bar downwards.
        const hvnLow = mustParse(JSON.stringify({ ...handoffSnapshot, next_hvn_level: 140.0 }));
        assert.equal(hvnLow.valueBar.min, 140.0);
        assert.equal(hvnLow.valueBar.hvnFrac, 0);
        assert.ok(hvnLow.valueBar.valFrac > 0);
    });
});

describe('amtVisualCore — scenario activation rules', () => {
    const run = (input: Partial<{
        event: string | null; zone: string | null; effortResult: string | null; deltaSign: string | null;
    }>) => deriveAmtScenarios({
        event: input.event ?? null,
        zone: input.zone ?? null,
        effortResult: input.effortResult ?? null,
        deltaSign: input.deltaSign ?? null,
    });

    it('activates exactly one of the four fixed branches', () => {
        const cases = [
            { event: 'val_sweep_reclaimed', zone: 'discount', effortResult: 'absorption', deltaSign: 'positive' },
            { event: 'vah_sweep_rejected', zone: 'premium', effortResult: 'absorption', deltaSign: 'negative' },
            { event: 'poc_retest', zone: 'equilibrium', effortResult: 'neutral', deltaSign: 'neutral' },
            { event: 'breakout_lvn', zone: 'premium', effortResult: 'continuation', deltaSign: 'positive' },
            { event: 'breakdown', zone: 'discount', effortResult: 'continuation', deltaSign: 'negative' },
            { event: 'none', zone: 'discount', effortResult: 'absorption', deltaSign: 'positive' },
            { event: 'none', zone: 'premium', effortResult: 'absorption', deltaSign: 'negative' },
            { event: 'none', zone: 'discount', effortResult: 'continuation', deltaSign: 'negative' },
            { event: 'none', zone: 'premium', effortResult: 'continuation', deltaSign: 'positive' },
            { event: 'none', zone: 'equilibrium', effortResult: 'neutral', deltaSign: 'neutral' },
            { event: 'none', zone: 'discount', effortResult: 'neutral', deltaSign: 'positive' },
            {},
        ];
        for (const input of cases) {
            const r = run(input);
            const active = AMT_SCENARIO_ORDER.filter(id => r[id]);
            assert.equal(active.length, 1, `exactly one active for ${JSON.stringify(input)}, got ${active.join(',')}`);
        }
    });

    it('maps each explicit event to its branch', () => {
        assert.equal(run({ event: 'val_sweep_reclaimed' }).shakeout, true);
        assert.equal(run({ event: 'vah_sweep_rejected' }).shakeout, true);
        assert.equal(run({ event: 'poc_retest' }).breakout_retest, true);
        assert.equal(run({ event: 'breakout_lvn' }).breakout_retest, true);
        assert.equal(run({ event: 'breakdown' }).breakdown, true);
        assert.equal(run({ event: 'none', zone: 'equilibrium' }).hvn_chop, true);
    });

    it('falls back to zone/effort/delta when event is none or absent, mirrored for shorts and longs', () => {
        // Absorption or exhaustion at either edge of value (step 1).
        assert.equal(run({ zone: 'discount', effortResult: 'absorption' }).shakeout, true);
        assert.equal(run({ zone: 'discount', effortResult: 'exhaustion' }).shakeout, true);
        assert.equal(run({ zone: 'premium', effortResult: 'absorption' }).shakeout, true, 'a short\'s step 1 is not hvn_chop');
        assert.equal(run({ zone: 'premium', effortResult: 'exhaustion' }).shakeout, true);
        // Continuation with a confirming delta leads out of the matching edge of value.
        assert.equal(run({ zone: 'premium', effortResult: 'continuation', deltaSign: 'positive' }).breakout_retest, true);
        assert.equal(run({ zone: 'discount', effortResult: 'continuation', deltaSign: 'negative' }).breakdown, true);
        // A continuation without the confirming delta is no set up at all.
        assert.equal(run({ zone: 'premium', effortResult: 'continuation', deltaSign: 'negative' }).hvn_chop, true);
        assert.equal(run({ zone: 'discount', effortResult: 'continuation', deltaSign: 'positive' }).hvn_chop, true);
        assert.equal(run({ zone: 'equilibrium', effortResult: 'neutral' }).hvn_chop, true);
        assert.equal(run({ zone: 'premium', effortResult: 'neutral' }).hvn_chop, true);
        assert.equal(run({}).hvn_chop, true, 'no information is the honest no-trade branch');
    });

    it('the parsed model carries all four branches in fixed order with the derived active flag', () => {
        const m = mustParse(JSON.stringify(handoffSnapshot));
        assert.deepEqual(m.scenarios.map(s => s.id), ['breakout_retest', 'shakeout', 'hvn_chop', 'breakdown']);
        assert.deepEqual(m.scenarios.filter(s => s.active).map(s => s.id), ['shakeout']);
    });

    it('derives the action from the 2-step gate and the 3-streak breaker when action is absent', () => {
        const base = { streak: { consecutiveWins: 0, consecutiveLosses: 0 } };
        assert.equal(deriveAmtAction({ ...base, step1: false }), 'WAIT');
        assert.equal(deriveAmtAction({ ...base, step1: true }), 'WATCH');
        // Both steps true in discount, but BTC is selling off: the detector would refuse this long.
        const { action: _none, ...blocked } = { ...handoffSnapshot, zone: 'discount', entry_gate_step1_anomaly: true, entry_gate_step2_confirm: true, btc_state: 'aggressive_selloff' } as Record<string, unknown>;
        assert.equal(mustParse(JSON.stringify(blocked)).action, 'WATCH');
        assert.equal(
            deriveAmtAction({ step1: true, streak: { consecutiveWins: 3, consecutiveLosses: 0 } }),
            'PAUSE_TRADING',
        );
        assert.equal(
            deriveAmtAction({ step1: false, streak: { consecutiveWins: 0, consecutiveLosses: 3 } }),
            'PAUSE_TRADING',
        );
        // The parser uses the fallback when the payload has no action string.
        const { action: _omit, ...noAction } = handoffSnapshot;
        assert.equal(mustParse(JSON.stringify(noAction)).action, 'WATCH');
    });
});

describe('toolVisualCore — dispatch of both AMT tool names', () => {
    it('routes amt_auction_snapshot and august_offline_amt_snapshot to parseAmtVisual', () => {
        const text = JSON.stringify(fullSnapshot);
        const visuals = parseToolVisualsFromPayloads([
            { toolCallId: 'tc-a', name: 'amt_auction_snapshot', text },
            { toolCallId: 'tc-b', name: 'august_offline_amt_snapshot', text },
            { toolCallId: 'tc-c', name: 'amt_auction_snapshot', text: '{broken' },
            { toolCallId: 'tc-d', name: 'some_other_tool', text },
            { toolCallId: 'tc-e', name: 'mcp__august__august_offline_amt_snapshot', text },
        ]);
        assert.equal(visuals.length, 3);
        assert.equal(visuals[0].kind, 'amt_snapshot');
        assert.equal(visuals[0].toolCallId, 'tc-a');
        assert.equal(visuals[1].kind, 'amt_snapshot');
        assert.equal(visuals[1].toolCallId, 'tc-b');
        assert.equal(visuals[2].kind, 'amt_snapshot');
        assert.equal(visuals[2].toolCallId, 'tc-e');
    });

    it('recognises the bare names and their mcp__ prefixed spellings', () => {
        assert.equal(isAmtToolPayloadName('amt_auction_snapshot'), true);
        assert.equal(isAmtToolPayloadName('august_offline_amt_snapshot'), true);
        assert.equal(isAmtToolPayloadName('mcp__august__amt_auction_snapshot'), true);
        assert.equal(isAmtToolPayloadName('mcp__august__august_offline_amt_snapshot'), true);
        assert.equal(isAmtToolPayloadName('scout_market'), false);
        assert.equal(isAmtToolPayloadName('amt_auction_snapshot_extra'), false);
    });
});

describe('AmtAuditCard — rendered markup', () => {
    it('renders every required testid, the four scenario tabs and the missing-feeds line', () => {
        const model = mustParse(JSON.stringify(handoffSnapshot));
        const html = renderToStaticMarkup(
            React.createElement(ToolVisualCard, { visual: model }),
        );
        for (const id of [
            'tool-visual-card', 'amt-audit-card', 'amt-value-bar',
            'amt-gate-step1', 'amt-gate-step2', 'amt-action', 'amt-missing-feeds', 'amt-effort-pill',
        ]) {
            assert.match(html, new RegExp(`data-testid="${id}"`), `missing testid ${id}`);
        }
        assert.match(html, /data-visual-kind="amt_snapshot"/);
        assert.match(html, /AMT Audit · SOLUSDT/);
        for (const id of AMT_SCENARIO_ORDER) {
            assert.match(html, new RegExp(`data-testid="amt-scenario-tab-${id}"`), `missing tab ${id}`);
            assert.match(html, new RegExp(`role="tab"[^>]*aria-selected="(true|false)"[^>]*data-testid="amt-scenario-tab-${id}"|data-testid="amt-scenario-tab-${id}"[^>]*aria-selected="(true|false)"`), `tab ${id} needs aria-selected`);
        }
        assert.match(html, /aria-selected="true"[^>]*data-testid="amt-scenario-tab-shakeout"|data-testid="amt-scenario-tab-shakeout"[^>]*aria-selected="true"/);
        assert.match(html, /data-testid="amt-action"[^>]*>WATCH</);
        assert.match(html, /Missing feeds:[^<]*btc_dominance_pct/);
        assert.match(html, /role="tablist"/);
        assert.match(html, /role="tabpanel"/);
        // The Value Area bar is pure divs/CSS widths: no raw SVG inside it.
        const barStart = html.indexOf('data-testid="amt-value-bar"');
        const barEnd = html.indexOf('data-testid="amt-effort-pill"');
        assert.ok(barStart >= 0 && barEnd > barStart, 'value bar section should be present');
        const valueBarHtml = html.slice(barStart, barEnd);
        assert.doesNotMatch(valueBarHtml, /<svg/);
        assert.match(valueBarHtml, /width:\s*[0-9.]+%/);
    });

    it('prints the value area itself and dashes for an unreported streak', () => {
        const model = mustParse(JSON.stringify({ ...handoffSnapshot, streak_state: {} }));
        const text = renderToStaticMarkup(React.createElement(AmtAuditVisualBody, { visual: model })).replace(/<[^>]+>/g, '');
        assert.match(text, /Value Area142\.50? – 149\.80?/);
        assert.match(text, /Streak —W \/ —L/);
    });

    it('renders a PAUSE_TRADING badge and the empty missing-feeds state', () => {
        const paused: AmtVisualModel = {
            ...mustParse(JSON.stringify(fullSnapshot)),
            action: 'PAUSE_TRADING',
            missingFeeds: [],
        };
        const html = renderToStaticMarkup(React.createElement(AmtAuditVisualBody, { visual: paused }));
        assert.match(html, /data-testid="amt-action"[^>]*>PAUSE_TRADING</);
        assert.match(html, /Missing feeds: none/);
    });
});
