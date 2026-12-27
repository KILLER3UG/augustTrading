# AMT Master Playbook

Auction Market Theory and orderflow for **Lane 2** of August Trading: the intraday audit desk. Every
rule here is read off the deterministic snapshot (`august_offline_amt_snapshot` over MCP, or
`august-cli quant amt-snapshot --symbol SOLUSDT [--tf-setup 30m] [--tf-trigger 15m] [--json]`) and
ends in a **signal or a refusal**, never in an exchange order. August places no orders, holds no
exchange account and no trading key: the agent proposes, deterministic code checks, the trader
decides. Product directive: [product/focus.md](product/focus.md).

The agent procedure that follows this playbook is
[agentClient/skills/amt-orderflow/SKILL.md](../agentClient/skills/amt-orderflow/SKILL.md).

---

## 1. Two lanes, one authority

| Lane | What it is | What decides |
|---|---|---|
| **Lane 1 — Systematic Quant Portfolio** | The `K2-CSMF-v2` core (market-neutral paired basket) plus the `V3-S1` Spot-Perp idle-cash overlay. Deterministic, portfolio-level, backtested 2020–2024 and OOS-checked. | Its own weights, hedges and exits. It is the only lane with a verified edge. |
| **Lane 2 — Intraday AMT / Orderflow Audit Desk** | This playbook: one symbol, one snapshot, the 2-step gate, four branches. | Whether a *signal* exists on that symbol, with its own small risk budget. |

1. **Lane 2 never overrides Lane 1.** A Lane 2 long does not add to, trim, hedge or re-weight a
   Lane 1 basket. It is a separate signal with separate risk.
2. **When Lane 1 disagrees, Lane 1 wins.** If the causal `K2-CSMF-v2` signal for the symbol opposes
   the Lane 2 direction, Lane 2 drops to `WATCH` or refuses. The deterministic check is
   `august_offline_csmf_gate` (`action: present_trade` with the direction, the `csmf` object and a
   structured `hedgeLeg` or rationale).
3. **Lane 1 is hedged by construction.** A naked directional version is not Lane 1; do not present
   one as such.
4. **Lane 2 earns trust by evidence, not by narrative.** Each rule is honestly backtested on
   2020–2024 before it is trusted mechanically (the Clock A evidence section). Until then it is
   execution context.
5. **Lane 2 risk is capped:** one AMT position per symbol, size from `trade_math`, and the streak
   breaker (section 9). No averaging down, no re-entry in the same value area after a stop without
   a fresh snapshot.
6. **Both lanes are hedged or sized, never "conviction-sized".** A big position is a big loss with a
   better story.

The ledger `quant/research_ledger.jsonl` owns every Lane 1 number (rows `H-011`, `V3-S1-SPOT-PERP`,
`V3-S1-OOS-CHECK`): quote the file, not a copied Sharpe.

## 2. Core rules

- **R1 — No Discount, No Pressure, No Entry.** Longs only strictly below the value midpoint
  (`POC → VAL`, `zone: discount`). Shorts only strictly above it (`POC → VAH`, `zone: premium`). At
  or inside `POC` (`equilibrium`) there is no location, so there is no entry.
- **R2 — A pattern is not a reason.** Never enter on a wick, an FVG touch, an order-block touch, a
  double bottom/top, a trendline break or a CHoCH **alone**. Each is at most a location hint; the
  gate still has to pass on the tape.
- **R3 — The 2-step gate is mandatory** (section 3). Both steps true, or the answer is `WAIT` /
  `WATCH`.
- **R4 — Never chase.** A high `distance_from_val_atr` after a missed `VAL` means you wait for a
  `POC` retest (entry model 2), not a market entry.
- **R5 — The stop is structural and moves one way: toward invalidation.** Never widen it, never
  "give it room", never average down.
- **R6 — One position per symbol**, one symbol at a time, and a stop is a stop: after it fills, a
  new entry needs a new snapshot.
- **R7 — A null feed is `WAIT`, never an assumption.** If the decision needs a field that is null
  (today: `btc_dominance_pct`, `btc_dominance_trend`, `total_mcap_trend`, `liquidation_imbalance`),
  say so and wait on that leg.
- **R8 — Signals only.** No exchange orders, no keys, no "just this once".

## 3. The 2-Step Confirmation Gate

**Step 1 — Anomaly at location.** Needs *both* halves:

- *Location*: `discount` for a long (price below `POC`), `premium` for a short (price above `POC`).
- *Anomaly*: `effort_result: exhaustion` (low volume, narrowing spread after a directional run) or
  `effort_result: absorption` (high/extreme_high volume, strong delta, small net price progress at
  `VAL`/`POC`/`VAH`).

Field: `entry_gate_step1_anomaly`.

**Step 2 — Aggressive confirmation:** high volume, a solid directional body (≥ 60 % of the bar's
range) and `delta_sign` confirming the intended direction (positive delta into an up close for a
long; negative into a down close for a short). Field: `entry_gate_step2_confirm`.

| step 1 | step 2 | `action` |
|---|---|---|
| false | false | `WAIT` |
| true | false | `WATCH` (armed, no entry) |
| false | true | `WAIT` (no location/anomaly: a chase) |
| true | true | `LONG_SETUP` or `SHORT_SETUP` by direction |

Both flags come from closed bars only. A forming bar is not evidence.

## 4. The three valid entry models

| # | Model | When | Entry | Stop (exact) | Targets | Refuse if |
|---|---|---|---|---|---|---|
| 1 | **Discounted VAL Sweep & Reclaim** (`val_sweep_reclaim`) | `event: val_sweep_reclaimed` (mirror `vah_sweep_rejected` for shorts), `zone: discount`, step 1 true at the sweep | The reclaim close back inside value, or the first `VAL` retest from above | **Strictly below `VAL`** — below the sweep low (the structural low), never a round number or a fixed % | `POC`, then `VAH`, then `next_hvn_level` | The "reclaim" is a wick back inside without an aggressive close |
| 2 | **Missed VAL → POC Retest** (`missed_val_poc_retest`) | `VAL` was missed and `distance_from_val_atr` is high (anti-chase) | Only the `POC` retest that holds: rejection at `POC` with step 2 in the trend direction | **Strictly below `POC`** (long) / **strictly above `POC`** (short) | Back to `VAH` (long) or `VAL` (short), then the prior extreme | Price closes through `POC` against you — that is the `breakdown` branch |
| 3 | **Imbalance Breakout Continuation into LVN** (`lvn_breakout_continuation`) | Acceptance beyond `VAH` (long) / `VAL` (short) and the next node is an air pocket (`next_lvn_zone`) | Partial on the acceptance close, add on the retest of the broken level | **Below the retest shelf** (long): the last accepted `POC`/`VAL` of the new value area — never back inside the old one | Far edge of `next_lvn_zone`, then the `next_hvn_level` magnet | The breakout bar is high volume with no follow-through (that is absorption at the extreme → a possible `shakeout`, not a breakout) |

Only these three. Anything else is a pattern with a story attached (R2).

## 5. The four-branch scenario output (mandatory)

Every read ends with **all four branches**, never a single blind binary call. The ids are fixed; a
branch is a conditional ("if the snapshot shows X, then Y"), and the branch table is mirrored per
bias:

| Branch id | Long bias | Short bias | `then` |
|---|---|---|---|
| `breakout_retest` / `poc_retest` | Accepts above `VAH`, holds on the `VAH` retest | Accepts below `VAL`, fails the `VAL` retest | Continuation in the accepted direction |
| `shakeout` | `VAL` swept and reclaimed fast | `VAH` swept and rejected fast | Reversal entry, stop beyond the sweep |
| `hvn_chop` | Trapped inside a high-volume node, no delta edge, `va_overlap_pct` high | Same | **`SKIP_DEAD_ZONE`** — no volume edge, 50/50 |
| `breakdown` | Accepts below `VAL` against a long | Accepts above `VAH` against a short | **`INVALIDATE_BIAS`** — hard stop, **never widen SL** |

Example (symbolic: `<price>` stands for a number the live snapshot fills; no level here is a real
market level, and `targets` are named levels, not dated price calls):

```json
{
  "asset": "<SYMBOL>",
  "asof_ms": "<asof_ms from the snapshot>",
  "action": "WATCH",
  "bias": "long",
  "gate": { "step1_anomaly": true, "step2_confirm": false },
  "location": { "zone": "discount", "price": "<price>", "val": "<price>", "poc": "<price>", "vah": "<price>" },
  "entry_model": ["missed_val_poc_retest", "val_sweep_reclaim", "lvn_breakout_continuation"],
  "entry_model_chosen": "none until step 2 confirms",
  "regime_leg": "WAIT",
  "missing_feeds": ["btc_dominance_pct", "btc_dominance_trend", "total_mcap_trend", "liquidation_imbalance"],
  "scenarios": [
    {
      "id": "breakout_retest",
      "if": "trigger TF accepts above VAH and the VAH retest holds with positive delta",
      "then": "LONG_SETUP",
      "entry": "VAH retest close",
      "stop": "below the VAH retest shelf",
      "targets": ["next_hvn_level", "next_lvn_zone far edge"],
      "invalidate": "close back inside value after the retest"
    },
    {
      "id": "shakeout",
      "if": "VAL is swept and reclaimed with positive delta inside a few trigger bars",
      "then": "LONG_SETUP",
      "entry": "VAL reclaim close",
      "stop": "strictly below the VAL sweep low",
      "targets": ["POC", "VAH"],
      "invalidate": "acceptance below the sweep low"
    },
    {
      "id": "hvn_chop",
      "if": "price inside the HVN with va_overlap_pct >= 60 and no delta edge",
      "then": "SKIP_DEAD_ZONE",
      "entry": null, "stop": null, "targets": [],
      "invalidate": "a new value area forms outside the node"
    },
    {
      "id": "breakdown",
      "if": "trigger TF closes below VAL with negative delta and holds below it",
      "then": "INVALIDATE_BIAS",
      "entry": null,
      "stop": "the existing hard stop - NEVER widened",
      "targets": [],
      "invalidate": "n/a - the read is void until a fresh snapshot"
    }
  ]
}
```

For a short bias the branch conditions mirror (sweep `VAH`, break `VAL`, invalidate above `VAH`). The
`hvn_chop` branch is never omitted "because a setup looks good": it is the honest no-trade.

## 6. BTC and regime gate

BTC first, always. An alt read that starts on the alt is a read of the wrong tape.

1. **BTC state** (`btc_state`):
   - `healthy_pullback_complete` or `range` → alt longs allowed.
   - `impulse_up_no_first_pullback` → alt longs at `WATCH` at most (you would be buying BTC's late impulse).
   - `below_1h_ema50` → alt longs blocked: BTC is not above its 1h EMA50, which is not yet a selloff.
   - `aggressive_selloff` → alt longs blocked; alt shorts and BTC shorts are the only reads.
   - BTC itself may be read in any state by its own snapshot.
2. **Coin/BTC relative strength** (`coin_vs_btc_rs`): an alt long needs `neutral` or
   `outperforming`; `lagging` plus weak BTC is a no-trade, and `lagging` is *supportive* for an alt
   short.
3. **BTC.D and TOTAL veto:** `BTC.D >= 59 %` **and rising** while total market cap (`TOTAL`) is
   **falling** vetoes aggressive altcoin longs (liquidity is rotating into BTC). **Today
   `btc_dominance_pct`, `btc_dominance_trend` and `total_mcap_trend` are null** and listed in
   `missing_feeds`: the agent must output `WAIT` on that leg and say the feeds are unavailable. It
   must never assume "BTC.D is under 59 %" or "TOTAL is rising". While the leg is `WAIT`, an alt long
   can be at most `WATCH`.
4. **Liquidation feed** (`liquidation_imbalance`) is null too (no paid feed): never infer a cascade
   direction from it, and never claim liquidations you cannot measure.
5. **Session context** (section 7) changes what you expect from the tape; it does not loosen the gate.

## 7. Sessions (UTC)

| `session` | UTC window | Tape character | How the playbook reads it |
|---|---|---|---|
| `asian` | 00:00–08:00 | Thin, range/mean-reverting | Fade `VAH`/`VAL` edges with nearer targets; breakouts fail more often; the Asian range is the day's reference for sweeps |
| `london` | 07:00–16:00 | Liquidity arrives, trends and breakouts | Trust acceptance and `LVN` travel (model 3); the 07:00–08:00 overlap with Asia is the first fake-out window |
| `new_york` | 13:00–22:00 | Highest volume, sweeps and reversals | Expect the Asian/London extreme to be swept then reclaimed (`shakeout` branch); 13:00–16:00 overlaps London and is the most violent window |

`session` is a single tag on the last closed setup bar. During overlaps read it as "which session
owns this bar", not "only one session is open". Never re-derive the tag yourself: quote the field.

## 8. The 9-point blue-chip screening checklist

The universe screen, applied before the snapshot is worth reading. Large cap is `>= $10B`, mid is
`$1B–$9.9B` (`market_cap_tier: large_cap | mid_cap | unknown`).

1. **Market-cap tier:** `large_cap` (>= $10B) is the default universe; `mid_cap` ($1B–$9.9B) only
   with tighter risk and every liquidity check below; below $1B is out of scope.
2. **Multi-cycle survival:** the asset lived through at least one > 70 % drawdown cycle and kept its
   listings and liquidity.
3. **Deep multi-exchange liquidity:** quoted on at least two major venues (Binance, Bybit, OKX,
   Hyperliquid), with perp *and* spot books deep enough that size is a few bps.
4. **Real measurable orderflow:** a perp market with genuine taker volume, so Volume Delta is real
   and not synthesized.
5. **ETF / institutional access:** a spot ETF, futures ETF, custody product or major index
   membership exists (or is in review) — that is what makes the auction institutional, not retail-only.
6. **Clean token/corporate status:** no delisting notice, chain halt, token migration, exploit or
   regulatory action in the last 90 days.
7. **No memecoin economics:** real product, fees or a monetary role in a top network; circulating
   supply a meaningful share of FDV; no dominant unlock cliff.
8. **Readable carry:** funding and basis quoted normally, so crowding and carry can be measured
   rather than guessed.
9. **Data integrity:** 30m/15m/4h/1D klines with `taker_buy_volume` exist for the symbol, and the
   ticker was not renamed inside the lookback window.

**Avoid low caps and memecoins:** they fail points 1, 2, 3, 4, 5 and 7 at once, and their value areas
are a few orders deep — the AMT read there is noise with a story attached.

## 9. The 3-streak circuit breaker

- `streak_state.consecutive_losses >= 3` → `action: PAUSE_TRADING`. Stop the day, re-read the last
  three plans, write one process change, and resume only on a fresh snapshot after it.
- `streak_state.consecutive_wins >= 3` → also `PAUSE_TRADING`. The winning run is evidence of a
  regime and regimes break exactly where the fourth trade gives it back. Re-snapshot, keep size
  unchanged, never raise size on a streak.
- The breaker counts **closed** trades from the journal. It cannot be gamed: widening a stop to
  avoid a loss neither saves the trade nor the streak, it only makes the loss larger when it comes.
- If the snapshot says `PAUSE_TRADING`, that is the answer regardless of how good the setup looks.

## 10. Worked walkthroughs

Illustrative procedures only: symbolic levels (`VAL`/`POC`/`VAH`) or clearly hypothetical numbers,
no dated prices, no real calls.

### A. JTO — bearish absorption short at the daily VAH

*Context:* the daily profile is in balance and price tags above the daily `VAH` into premium.

*Snapshot to expect:* `zone: premium`, price > `levels.vah`; `vsa_tier: extreme_high`;
`delta_sign: positive`; `effort_result: absorption`; `htf_structure: bearish_below_swing_high`;
`event: vah_sweep_rejected` once rejected.

1. Read the daily `VAH`/`POC`/`VAL` and the 4h trend. Only a short is on the table while price is
   above `VAH` (R1).
2. **Step 1:** absorption at `VAH` — extreme volume, positive delta (buyers aggressive) but no
   progress above `VAH`. Supply is absorbing demand: a bearish anomaly at a premium location.
3. **Step 2:** on the trigger timeframe, wait for the rejection close back inside value with
   negative delta and a solid down body. Until then the answer is `WATCH`.
4. **Model:** 2 (`poc_retest`) on the retest of `VAH`/`POC` from below after the rejection.
5. **Stop:** strictly above the `VAH` sweep high. **Targets:** `POC`, then `VAL`, then the next `LVN`
   below.
6. **Branches:** `breakdown` (acceptance above `VAH` with positive delta) = the absorption read was
   wrong → `INVALIDATE_BIAS`; `shakeout` = `VAH` swept and reclaimed → stand down one bar and
   re-read; `hvn_chop` = price stuck between `POC` and `VAH` → `SKIP_DEAD_ZONE`.

### B. BTC — 30m absorption → 15m POC breakdown

*Context:* at a 30m value-area high the tape prints extreme volume, strong positive delta and no
upside progress: buyers are being absorbed.

1. **Snapshot:** `timeframe_pair: 30m_setup_15m_trigger`; `effort_result: absorption`;
   `zone: premium`; step 1 true.
2. **Step 2:** the 15m trigger closes **below `POC`** with negative delta. The absorbed buyers are
   now trapped on the wrong side.
3. **Branch `poc_retest`:** the 15m retests `POC` from below and fails (rejection, negative delta) →
   `SHORT_SETUP`. Entry on the rejection.
4. **Stop:** strictly above `POC`. **Targets:** `VAL` first (partial), then the next `LVN` below if
   `VAL` breaks into an air pocket.
5. **Invalidation:** a 15m close back above `POC` with positive delta → `INVALIDATE_BIAS` (the
   absorption worked for the buyers). No re-entry until a new snapshot.

### C. SUI — bullish flag supply dry-up continuation, BTC-gated

*Context:* 4h uptrend above value, an impulse, then a flag.

1. **BTC gate first:** BTC `healthy_pullback_complete` or `range`; `coin_vs_btc_rs` neutral or
   outperforming. If BTC is `below_1h_ema50` or `aggressive_selloff`, `WATCH` at most. If `btc_dominance_*` is null,
   record `WAIT` on that leg (section 6).
2. **Flag read:** `vsa_tier` declining bar by bar across the flag (supply drying up), price holding
   the flag's mini-`POC`/`VAL`, `va_overlap_pct` high inside the flag (balance), `next_lvn_zone`
   above (air pocket).
3. **Step 1:** exhaustion of supply at the flag's `VAL`/`POC` (low volume, narrowing spread) while
   the flag is in discount to its own value. **Step 2:** the breakout bar with volume expansion,
   solid body and positive delta.
4. **Model 3:** partial on the acceptance close above the flag high, add on the retest of the flag
   high / `POC`.
5. **Stop:** below the flag low (the structure whose break kills the continuation). **Targets:**
   `next_hvn_level`, then the far edge of `next_lvn_zone`.
6. **Refuse:** a breakout bar with high volume and no follow-through (absorption) → read the
   `shakeout` branch instead (a sweep of the flag high returning inside = no long). If BTC flips to
   `aggressive_selloff` mid-trade, tighten to the `POC` trail.

### D. BEAT — top-down 1W → 1D → 4H → 1H crash-to-discount

1. **1W:** locate the multi-quarter value area and where the crash left it. Deep below the 1W `VAL`
   is deep discount, but the 1W `POC` below is the magnet. Never buy a 1W breakdown without a
   lower-timeframe reclaim.
2. **1D:** after the crash, look for exhaustion (`vsa_tier` falling, spreads narrowing) and a value
   area forming at the lows (`va_overlap_pct` rising): the auction is finding acceptance.
3. **4H:** check absorption at the low (extreme volume, positive delta, no new low) → step 1 true at
   a discount.
4. **1H:** the trigger. `event: val_sweep_reclaimed` with step 2 (positive delta, solid up body,
   volume expansion) → `LONG_SETUP`, model 1.
5. **Stop:** strictly below the 1H sweep low. **Targets:** 4H `POC`, then 1D `POC`, then 1D `VAH` —
   partial at each; the 1D `POC` is where the trapped shorts cover first.
6. **Invalidation:** a 1D close below the swept low with expanding negative delta →
   `INVALIDATE_BIAS`. No averaging down, no "it has to bounce".
7. **Refuse** if BTC is `below_1h_ema50` or `aggressive_selloff`, or the 1W level below is an untested `HVN` magnet.

## 11. Rule → snapshot field map

Each rule names the field of the `august_offline_amt_snapshot` / `august-cli quant amt-snapshot`
output that measures it.

| Rule | Field(s) | How it is read |
|---|---|---|
| R1 location | `zone`, `price`, `levels.val/poc/vah` | `discount` below `POC`, `premium` above it, `equilibrium` = no entry |
| R1 strictness | `levels.poc` | Longs strictly below `POC`; shorts strictly above |
| R2 pattern-alone ban | `event`, `effort_result`, `move_classification` | No pattern field can set step 2 by itself |
| R4 anti-chase | `distance_from_val_atr` | High after a missed `VAL` → `POC` retest only |
| Gate step 1 | `entry_gate_step1_anomaly` (+ `zone`, `effort_result`, `vsa_tier`, `delta_sign`) | Location AND anomaly |
| Gate step 2 | `entry_gate_step2_confirm` | Volume + body ≥ 60 % + confirming delta |
| Effort vs result | `effort_result`, `vsa_tier`, `delta_sign` | Exhaustion / absorption / continuation / neutral |
| Value acceptance | `va_overlap_pct` | `>= 60` after a trend = balance / acceptance |
| HTF context | `htf_structure`, `prior_trend` | Structure the read, never override the gate |
| Model 1 | `event: val_sweep_reclaimed` | Stop strictly below `VAL` |
| Model 2 | `event: poc_retest`, `distance_from_val_atr` | Stop strictly below `POC` |
| Model 3 | `event: breakout_lvn`, `next_lvn_zone` | Stop below the retest shelf |
| Targets | `next_hvn_level`, `next_lvn_zone`, `levels.*` | Named levels, not dated price calls |
| BTC gate | `btc_state` | BTC first (section 6) |
| Relative strength | `coin_vs_btc_rs` | Longs need neutral/outperforming |
| BTC.D / TOTAL veto | `btc_dominance_pct`, `btc_dominance_trend`, `total_mcap_trend` | **Null today** → `WAIT` on that leg |
| Liquidation feed | `liquidation_imbalance` | **Null today** → never inferred |
| Session | `session` | `asian` / `london` / `new_york` (UTC) |
| Universe screen | `market_cap_tier` | Plus the 9-point checklist (section 8) |
| Streak breaker | `streak_state.consecutive_wins/losses` → `action` | `>= 3` either way → `PAUSE_TRADING` |
| Decision | `action`, `bias` | `WAIT` / `WATCH` / `LONG_SETUP` / `SHORT_SETUP` / `PAUSE_TRADING` |
| Honesty | `missing_feeds` | Every null feed, named |
| Causality | `asof_ms` | Closed bars only, no lookahead |

## 12. Excluded

Not rules, not training material, never repeated as if true:

- **Dated dollar price targets** ("SOL to $500 by March").
- **Cycle-timing calls** ("the top is in", "the 4-year cycle bottoms here").
- **Coin shills** ("this is the next SOL").
- **"Spot always comes back"** — a spot bag is not a stop.
- Promo/affiliate pushes and unverified win-rate flexes (the curator's noise filter discards them).
- Vague motivational quotes dressed as method.

A rule that survives only because it sounds wise is not in this playbook.

## Clock A evidence (2020-2024)

**No rule here passed. All eight were rejected, including the full 2-step gate and the appendix
rules.** Measured by `quant/amt_backtest.py` (`H-AMT-12`–`H-AMT-16`) and
`quant/amt_appendix_backtest.py` (`H-AMT-17`–`H-AMT-19`) on 8 blue-chip perps (BTC, ETH, SOL, XRP,
DOGE, LINK, LTC, BCH), 2020-01-01 to 2024-12-31,
entry at the next bar's open, stop checked before target, funding charged. Results are in R (1 R = the
stop distance), at a 14 bps and a 30 bps round trip.

| Rule | Ledger id | Trades | Gross R | Net R @14 | Net R @30 | Win rate @30 | Positive years | DSR prob. | Verdict | Class |
|---|---|---|---|---|---|---|---|---|---|---|
| Full 2-step gate (this playbook, models 1 and 2) | `H-AMT-12` | 719 | -0.029 (t -0.76) | -0.175 | -0.344 | 40% | 0/5 | 0.00 | REJECTED | `no_edge`: gross result is noise |
| Sweep + reclaim + volume | `H-AMT-13` | 24,869 | -0.038 (t -3.04) | -0.243 | -0.477 | 32% | 0/5 | 0.00 | REJECTED | `trap`: loses before costs |
| Breakout + volume | `H-AMT-14` | 25,983 | -0.004 (t -0.29) | -0.203 | -0.430 | 33% | 0/5 | 0.00 | REJECTED | `no_edge`: gross result is noise |
| Order block / FVG / CHoCH + volume | `H-AMT-15` | 10,932 | +0.009 (t +0.50) | -0.188 | -0.412 | 34% | 0/5 | 0.00 | REJECTED | `no_edge`: gross result is noise |
| EMA9 cross + volume | `H-AMT-16` | 29,727 | +0.028 (t +2.47) | -0.181 | -0.422 | 34% | 0/5 | 0.00 | REJECTED | `execution_context`: small gross gain, smaller than costs |
| Hidden delta-vs-candle divergence (30m) | `H-AMT-17` | 713 | -0.121 (t -2.33) | -0.254 | -0.412 | 30% | 0/5 | 0.00 | REJECTED | `trap`: loses before costs without Step 2 confirmation |
| Direct order-flow override at VAH/VAL (≤ 0.5 ATR) | `H-AMT-18` | 1,896 | +0.044 (t +1.17) | -0.104 | -0.281 | 36% | 0/5 | 0.00 | REJECTED | `no_edge`: gross noise, negative net after fees |
| 6:1 MTF EMA9 pullback (90m → 15m proxy) | `H-AMT-19` | 63,000 | +0.009 (t +1.12) | -0.308 | -0.669 | 33% | 0/5 | 0.00 | REJECTED | `no_edge`: gross noise; 15m fees crush it (5m drag is worse) |

- **To pass**, a rule needed all of: net R above 0 at 30 bps, at least 4 of 5 positive years, and a
  Deflated Sharpe probability of at least 0.95 after all cumulative trials (`117` for
  `H-AMT-12`–`H-AMT-16`; `120` for `H-AMT-17`–`H-AMT-19`).
- **Costs are not the whole story.** The 2-step gate's gross result is itself indistinguishable from
  zero, and fading single-bar hidden delta-vs-candle divergence (`H-AMT-17`) loses `-0.121 R` gross
  (`t -2.33`) before fees.
- **90m → 15m is an optimistic proxy for 30m → 5m scalping.** Canonical perp parquet starts at 15m
  (`5m.parquet` is absent), so `H-AMT-19` resampled 6 closed 15m bars to 90m (exact 6:1 ratio).
  Because 15m ATR is wider than 5m ATR, 14/30 bps fees are milder on 90m → 15m than on 30m → 5m, yet
  net R was still `-0.308` / `-0.669`.
- **`t` is clustered by day**, because several coins signalling together are close to one bet.
- **The live default is not exactly what was measured.** The backtest confirms on the next 30m bar;
  the snapshot defaults to a 15m confirming bar, which can fire earlier. `--tf-trigger 30m` gives the
  measured rule, and a parity test holds the detector to it.
- **Not measured:** model 3 (LVN breakout continuation) as written, the pause after a streak, partial
  exits, discretionary reads of the 4 branches, raw 30m → 5m klines, any coin outside the 8, and the daily K2 crossover
  test (`NOT_RUN`: it needs the 30-coin daily panel).
- **Changed after a first look at the results:** the order-block bar, the class labels, and booking
  profit on the exit day (`H-AMT-12`–`H-AMT-16`). `H-AMT-17`–`H-AMT-19` were pre-registered with zero post-result changes. The pass rule did not change, and every rule was rejected before and after.
- 2025 and later data stays sealed: it is opened only for a rule that passes here, and none did.

A rule with no PASS above is not an edge: it can structure the read, but it never justifies an
expected return.

## 13. Agent & curator prompt contract

When wrapping this playbook into a local small-model prompt (3B–4B / SFT) or a creator-curation workflow:

1. **Deterministic code computes, the model narrates.** `august_offline_amt_snapshot` computes `action`,
   `bias`, `entry_gate_step1_anomaly`, `entry_gate_step2_confirm`, `btc_state`, `streak_state` and
   `missing_feeds`; `august_offline_trade_math` computes R:R, size and liquidation;
   `august_offline_csmf_gate` enforces Lane 1 authority. A small model never overrides a
   `WAIT`/`WATCH`/`PAUSE_TRADING` action and never does mental arithmetic.
2. **Action enum includes `WATCH`.** Valid actions are `WAIT`, `WATCH`, `LONG_SETUP`, `SHORT_SETUP`,
   `PAUSE_TRADING`. Every `null` field in `missing_feeds` keeps the regime leg at `WAIT` and must
   appear in SFT training examples so small models never fabricate `btc_dominance_pct` or
   `liquidation_imbalance`.
3. **No unquantified overrides.** Entering on single-bar hidden delta-vs-candle divergence (`H-AMT-17`,
   `trap`) or bypassing Step 2 without a bounded distance rule (`H-AMT-18`, `no_edge`) failed Clock A;
   do not add discretionary bypass clauses to small-model prompts.
4. **Curator 4-step gate.** `quant/creator_curator.py` runs Noise Filter → JSON Rule Cards
   (`CARD_FIELDS`) → read-only Conflict Digest (`PENDING_CLOCK_A`), and never edits this playbook. Any
   candidate rule must clear the Clock A backtest gate (recorded in `quant/research_ledger.jsonl`)
   before promotion or SFT use.
