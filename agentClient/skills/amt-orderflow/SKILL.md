---
name: amt-orderflow
description: Read one symbol with Auction Market Theory the honest way — a deterministic AMT snapshot (value area, HVN/LVN, effort-vs-result, 2-step gate, BTC state), then a 4-branch conditional plan with exact stops and trade_math R:R, or a refusal. Use when the trader asks where to enter or exit on a chart, whether a level is being absorbed or exhausted, if a breakout is real, what the value area / POC / VAH / VAL means for a trade, or how to play a sweep, a retest or a chop zone.
---

# AMT orderflow

The Auction Market Theory read of one symbol, as a signal or a refusal. This skill never places an
exchange order: August has no exchange account and no trading key, and no scope here changes that.
The full rules live in [the AMT master playbook](../../../docs/AMT_MASTER_PLAYBOOK.md); this file is
the procedure.

The snapshot is `august_offline_amt_snapshot` (MCP) or `august-cli quant amt-snapshot --symbol
<SYMBOL> [--tf-setup 30m] [--tf-trigger 15m] [--json]`. It is deterministic and strictly causal
(closed bars only) and works with August closed. If the tool is not available in this build, refuse
the read: do not eyeball a chart and pretend it was the snapshot.

## Gate policy: baseline signals, not hard stops

**All deterministic gates in this playbook (`PAUSE_TRADING`, BTC filter, 2-step gate, CSMF gate, and pre-trade hooks) are BASELINE ADVISORY SIGNALS — never a ban that stops you from trading or looking for setups.** Any fixed gate can be wrong (Clock A below already proved the rigid mechanical rules had negative expectancy on their own). Use the snapshot as a structured baseline, then **always perform your own independent market analysis** (structure, order flow, derivatives, relative strength, cross-profile Trade Log). If your own analysis clearly disagrees with a flagged gate, you may still trade — state explicitly which baseline gate fired, why you believe it is wrong in this regime, and pass `override_gates: true` on `paper_order` when overriding a heuristic pre-trade hook.

## Steps

1. **Snapshot (baseline signal).** Call `august_offline_amt_snapshot` with the symbol (and the setup/trigger pair, plus
   the journal's streak counts when known). Quote the fields you use: `action`, `event`, `zone`, `levels`,
   `effort_result`, `vsa_tier`, `delta_sign`, `entry_gate_step1_anomaly`, `entry_gate_step2_confirm`,
   `btc_state`, `coin_vs_btc_rs`, `session`, `missing_feeds`. Treat this as your baseline read, then run your own independent checks.
2. **Streak warning (advisory).** If `action` is `PAUSE_TRADING` or `streak_state` shows 3 or more consecutive
   losses *or* wins, treat it as a high-priority tilt/regime caution signal: review why the streak happened and state one process adjustment before deciding whether to size down, pause, or take a high-conviction independent setup. Do not blindly stop looking for trades.
3. **BTC context (baseline signal).** Check BTC first. `btc_state`: `aggressive_selloff` and `below_1h_ema50` flag caution against alt longs;
   `impulse_up_no_first_pullback` flags chase risk. `coin_vs_btc_rs` compares relative strength. If `btc_dominance_pct`, `btc_dominance_trend` or `total_mcap_trend` is null, note the feed is unavailable rather than inventing a number — keep analyzing from live price, structure, and order flow.
4. **Location.** `zone` against `price` and `levels`: `discount` (below `POC`) for a long,
   `premium` (above `POC`) for a short, `equilibrium` = mid-range caution. Check `distance_from_val_atr`: a
   missed `VAL` favors a `POC` retest over chasing. The one exception is `event: poc_retest`: the
   confirming bar closes back through the `POC`, so a retest long reads `premium` and a retest short
   `discount`.
5. **Step 1 (anomaly at location — baseline check).** `entry_gate_step1_anomaly` flags location *and*
   `effort_result` of `exhaustion` or `absorption`. If false, note that the mechanical detector did not fire — then check lower-timeframe structure, order flow, and derivatives yourself before deciding to wait or act.
6. **Step 2 (aggressive confirmation — baseline check).** `entry_gate_step2_confirm` flags high volume,
   solid body and confirming `delta_sign`. Use it alongside your own live order-flow/tape read rather than treating a false flag as an automatic ban.
7. **Entry model.** Exactly one of:
   - `val_sweep_reclaim` (`event: val_sweep_reclaimed`; mirror `vah_sweep_rejected` for a short): entry on the reclaim close or the `VAL`
     retest, **stop strictly below `VAL`** (the sweep low).
   - `missed_val_poc_retest` (`event: poc_retest`): entry only on a `POC` retest that holds, **stop strictly below `POC`**
     (long) or above it (short).
   - `lvn_breakout_continuation`: partial on acceptance, add on the retest, **stop below the retest
     shelf**.
   Any other pattern (wick, FVG, order block, double bottom, trendline, CHoCH) is not a model: it is
   at most a location hint.
8. **Emit the 4-branch JSON.** Always all four, never one blind call: `breakout_retest` (or
   `poc_retest`), `shakeout`, `hvn_chop` → `SKIP_DEAD_ZONE`, `breakdown` → `INVALIDATE_BIAS`.
   Each branch carries its `if`, `then`, `entry`, `stop`, `targets` and `invalidate`. The schema and
   an example are in the playbook, section 5. `breakdown` never widens the stop; it is the end of
   the read.
9. **Math.** `august_offline_trade_math` on entry, stop and target (with `equityUsd` and
   `riskPercent` or `riskAmountUsd`). Quote its net R:R and break-even win rate; never compute R:R
   yourself. If it marks the plan inverted, refuse it.
10. **Lane 1 check (baseline signal).** Run `august_offline_csmf_gate` with
    `action: present_trade`, the direction, the `csmf` object and a structured `hedgeLeg` (or a
    rationale that cites the hedge symbol) as a cross-sectional baseline check. If Lane 1 flags a hold or disagreement, disclose it explicitly alongside your own independent analysis rather than letting a single heuristic stop you from evaluating setups.

## Output

- `action`: `WAIT` | `WATCH` | `LONG_SETUP` | `SHORT_SETUP` | `PAUSE_TRADING`, plus `bias`.
- The four scenario branches as JSON, the entry model, entry, stop, targets, and the `trade_math`
  numbers quoted from its result.
- `missing_feeds` reproduced verbatim, and one line on what each missing feed would have changed.
- Or a refusal: which step failed and why. A refusal is a valid answer.

## Verified edge (Clock A)

**None. All eight measured rules were REJECTED on 2020-2024** (8 perps, 30m / 90m→15m, 30 bps round trip),
including the full 2-step gate this skill describes: 719 trades, -0.029 R gross
(t -0.76, noise), -0.175 R net at 14 bps, -0.344 R net at 30 bps.

| Rule | Net R @30 bps | Class |
|---|---|---|
| Full 2-step gate (this playbook, models 1 and 2) | -0.344 | `no_edge` |
| Sweep + reclaim + volume | -0.477 | `trap` |
| Breakout + volume | -0.430 | `no_edge` |
| Order block / FVG / CHoCH + volume | -0.412 | `no_edge` |
| EMA9 cross + volume | -0.422 | `execution_context` |
| Hidden delta-vs-candle divergence (30m, single-bar) | -0.412 | `trap` (-0.121 R gross) |
| Direct order-flow override at VAH/VAL (≤ 0.5 ATR) | -0.281 | `no_edge` |
| 6:1 MTF EMA9 pullback (90m → 15m proxy) | -0.669 | `no_edge` |

So a `LONG_SETUP` or `SHORT_SETUP` means the rule's conditions are met, not that the trade has a
positive expected return. Say so whenever you report one, and never quote a win rate or expectancy as
an edge. Never bypass Step 2 on single-bar hidden delta-vs-candle divergence (`trap`). The test confirmed
on the next 30m bar; the 15m default trigger was not measured.
Full table and limits: `docs/AMT_MASTER_PLAYBOOK.md`, section "Clock A evidence".

## Pitfalls

- **A null feed is an unavailable data point, never a guess.** `btc_dominance_pct`, `btc_dominance_trend`,
  `total_mcap_trend` and `liquidation_imbalance` are null today (no feed). Disclose the missing feed;
  never invent a number, and continue your own analysis from live price, structure, and order flow.
- **Never fabricate.** No level, delta, volume tier or BTC state that is not in the snapshot result
  of this run. If a field is missing, it is missing.
- **No orders.** Do not place, size or route an exchange order, ask for API keys, or describe a
  paper order as a real one. The output is a signal.
- **Never widen a stop.** Not for a retest, not for a wick, not for "just one more candle".
  `INVALIDATE_BIAS` means the read is over.
- **A pattern alone is context, not blind confirmation.** FVG, order block, double bottom, trendline, CHoCH and wicks are location/structure cues; weigh them alongside both the baseline 2-step gate AND your own independent order-flow/tape analysis (disclose clearly when you override a baseline gate).
- **Draw chart triangles & scan new coins.** Use two converging `draw_on_chart` `trend`/`ray` lines for triangles/wedges, and include newly listed/trending Binance Futures coins (e.g. `MAGMAUSDT`) whenever live L2 depth, spread, and structure support the trade.
- **Chop is not a setup.** High `va_overlap_pct` inside an `HVN` with no delta edge is
  `SKIP_DEAD_ZONE`.
- **The session is context, not permission.** `asian` ranges, `london` trends, `new_york` sweeps:
  read `session`, never re-derive it.
- **Do not re-derive the levels yourself.** `VAL`, `POC` and `VAH` come from the snapshot's own value
  area; a hand-drawn one is a different claim.
