"""Quant Engine v3 Candidate Sleeves & Clock A Runner (Strictly Causal, Zero Lookahead).

Every candidate sleeve is evaluated ONLY on 2020-2024 through the immutable
`scripts/rsi_verifier.py` gatekeeper before any locked 2025+ OOS check is permitted.

Candidates:
  - V3-S0A-DEADBAND       (upgrade) : Causal no-trade rebalance deadband on K2-CSMF-v2
                                      to cut daily turnover fee drag.
  - V3-S0B-CONCAVE        (upgrade) : Winsorized carry pillar (clips extreme short-squeeze
                                      funding) + causal rebalance deadband.
  - V3-S2-VOL-TSMOM       (sleeve)  : Multi-horizon (14d/28d/60d) carry-throttled,
                                      fast/slow vol-targeted Time-Series Momentum on Top-30.
  - V3-S3-MACRO-THROTTLE  (upgrade) : Strictly point-in-time (`available_ts_ms`) VIX +
                                      stablecoin 14d flow gross-leverage brake on K2-CSMF-v2.
  - V3-S1-SPOT-PERP       (sleeve)  : Real Binance Spot + Short Perp delta-neutral basis
                                      cash-and-carry (exact spot/perp basis + real funding).

CLI Usage:
    python -X utf8 scripts/quant_v3_sleeves.py run-clock-a
    python -X utf8 scripts/quant_v3_sleeves.py fetch-spot
    python -X utf8 scripts/quant_v3_sleeves.py run-spot-perp
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from quant.paths import DATA_DIR, LEDGER_PATH, fetched_path, research_path  # noqa: E402

from quant.quant_alpha_engine import (  # noqa: E402
    BASE_FEE_BPS_RT,
    STRESS_FEE_BPS_RT,
    VOL_CAP,
    VOL_FLOOR,
    VOL_TARGET_ANN,
    _http_get_json,
    apply_causal_vol_target,
    compute_csmf_panel,
    run_backtest,
    summarize_backtest,
)
from quant.rsi_verifier import (  # noqa: E402
    DEFAULT_LEDGER_PATH,
    DISCOVERY_END,
    DISCOVERY_START,
    HypothesisSpec,
    append_ledger,
    combine_fixed_inverse_vol,
    compute_deflated_sharpe_ratio,
    cumulative_trials,
    load_discovery_panel,
    load_ledger,
    verify_candidate_weights,
)

SPOT_DISCOVERY_FILE = "binance_spot_daily_2020_2024.parquet"
SPOT_OOS_FILE = "binance_spot_daily_oos_2025plus.parquet"
SPOT_DISCOVERY_PARQUET = research_path(SPOT_DISCOVERY_FILE)
TRADFI_PARQUET = DATA_DIR / "external" / "tradfi_daily.parquet"
STABLECOINS_PARQUET = DATA_DIR / "external" / "stablecoins_daily.parquet"

# Liquid spot+perp majors for honest Spot-Perp Cash-and-Carry (excludes 1000* perp-only tokens)
SPOT_PERP_UNIVERSE = (
    "BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "AVAXUSDT",
    "LINKUSDT", "LTCUSDT", "DOTUSDT", "BCHUSDT", "UNIUSDT", "NEARUSDT", "ATOMUSDT", "APTUSDT",
    "ARBUSDT", "OPUSDT", "SUIUSDT", "FILUSDT", "TRXUSDT", "MATICUSDT", "ETCUSDT", "AAVEUSDT",
    "INJUSDT", "TIAUSDT", "WLDUSDT", "SEIUSDT", "FETUSDT", "RUNEUSDT",
)


# =============================================================================
# SLEEVE 0A: CAUSAL REBALANCE DEADBAND ON K2-CSMF-v2
# =============================================================================


def apply_causal_rebalance_deadband(
    weights: pd.DataFrame,
    deadband: float = 0.025,
    max_net_drift: float = 0.02,
) -> pd.DataFrame:
    """Suppress tiny same-side weight wiggles (< `deadband`) while enforcing entries/exits & neutrality.

    Strictly causal: row t depends ONLY on target row t and held row t-1.
    """
    arr = weights.fillna(0.0).to_numpy(dtype=np.float64)
    n_days, n_syms = arr.shape
    out = np.zeros_like(arr)
    prev = np.zeros(n_syms, dtype=np.float64)

    for t in range(n_days):
        tgt = arr[t]
        cur = np.empty(n_syms, dtype=np.float64)
        for j in range(n_syms):
            w_t = tgt[j]
            w_p = prev[j]
            # Always honor entries from 0, exits to 0, or sign flips
            if abs(w_t) <= 1e-9 or abs(w_p) <= 1e-9 or (w_t * w_p < 0.0):
                cur[j] = w_t
            elif abs(w_t - w_p) < deadband:
                cur[j] = w_p
            else:
                cur[j] = w_t

        # Keep book strictly dollar-neutral if deadband caused slight leg drift
        l_mask = cur > 1e-9
        s_mask = cur < -1e-9
        l_sum = float(cur[l_mask].sum())
        s_sum = float(-cur[s_mask].sum())
        if l_sum > 1e-9 and s_sum > 1e-9 and abs(l_sum - s_sum) > max_net_drift:
            target_leg = 0.5 * (l_sum + s_sum)
            cur[l_mask] *= target_leg / l_sum
            cur[s_mask] *= target_leg / s_sum
        elif (l_sum <= 1e-9) ^ (s_sum <= 1e-9):
            cur[:] = 0.0

        out[t] = cur
        prev = cur

    return pd.DataFrame(out, index=weights.index, columns=weights.columns)


def compute_csmf_deadband_weights(
    panel: Dict[str, pd.DataFrame],
    deadband: float = 0.025,
) -> pd.DataFrame:
    """V3-S0A: K2-CSMF-v2 with strictly causal rebalance deadband applied to final weights."""
    w = compute_csmf_panel(panel)["weights"]
    return apply_causal_rebalance_deadband(w, deadband=deadband)


# =============================================================================
# SLEEVE 0B: CONCAVE / WINSORIZED CARRY + DEADBAND ON K2-CSMF-v2
# =============================================================================


def compute_csmf_concave_carry_weights(
    panel: Dict[str, pd.DataFrame],
    fund_clip_daily: float = 0.0025,
    deadband: float = 0.025,
) -> pd.DataFrame:
    """V3-S0B: Winsorize extreme daily funding BEFORE computing carry pillar + deadband.

    Uses clipped funding strictly for signal generation while `run_backtest` still settles
    using the untouched raw realized `panel['next_fund']`!
    """
    sig_panel = dict(panel)
    sig_panel["fund"] = panel["fund"].clip(lower=-fund_clip_daily, upper=fund_clip_daily)
    w = compute_csmf_panel(sig_panel)["weights"]
    return apply_causal_rebalance_deadband(w, deadband=deadband)


# =============================================================================
# SLEEVE 2: VOL-MANAGED MULTI-HORIZON CARRY-THROTTLED TSMOM (TOP-30)
# =============================================================================


def compute_vol_tsmom_weights(
    panel: Dict[str, pd.DataFrame],
    horizons: Tuple[int, ...] = (14, 28, 60),
    fund_throttle_ann: float = 0.30,
    target_ann_vol: float = 0.15,
    deadband: float = 0.02,
) -> pd.DataFrame:
    """V3-S2: Multi-horizon risk-adjusted Time-Series Momentum with funding-drag throttle & vol target.

    - Strictly closed bars <= t.
    - Combines smooth tanh(risk-adjusted return) over 14d, 28d, 60d inside Top-30.
    - Halves crowded-funding side (e.g. longs paying > +30% APR funding, shorts paying > +30% APR).
    - Inverse-vol weighted across active Top-30, normalized to 1.0x gross before causal fast/slow vol target.
    """
    close = panel["close"]
    fund = panel["fund"]
    ret1 = panel["ret1"]
    univ = panel["univ"]

    vol20 = ret1.rolling(20, min_periods=12).std().clip(lower=VOL_FLOOR, upper=VOL_CAP)
    fund7_ann = fund.rolling(7, min_periods=4).mean() * 365.0

    sig_sum = pd.DataFrame(0.0, index=close.index, columns=close.columns)
    for h in horizons:
        rh = close / close.shift(h) - 1.0
        zh = rh / (vol20 * np.sqrt(float(h)))
        sig_sum = sig_sum + np.tanh(zh.clip(-4.0, 4.0)).fillna(0.0)
    raw_sig = (sig_sum / float(len(horizons))).where(univ, 0.0)

    # Funding-crowding throttle: halve long weight if paying extreme positive funding, halve short if paying extreme negative
    throttle = pd.DataFrame(1.0, index=close.index, columns=close.columns)
    throttle = throttle.mask((raw_sig > 0.0) & (fund7_ann > fund_throttle_ann), 0.5)
    throttle = throttle.mask((raw_sig < 0.0) & (fund7_ann < -fund_throttle_ann), 0.5)

    adj_sig = raw_sig * throttle
    raw_w = (adj_sig / vol20).where(univ, 0.0).fillna(0.0)

    # Cap individual coin at 12% of gross and normalize gross to <= 1.0x
    gross = raw_w.abs().sum(axis=1).replace(0.0, np.nan)
    w_1x = raw_w.div(gross, axis=0).fillna(0.0)
    w_1x = w_1x.clip(lower=-0.12, upper=0.12)
    gross2 = w_1x.abs().sum(axis=1).replace(0.0, np.nan)
    w_1x = w_1x.div(gross2.clip(lower=1.0), axis=0).fillna(0.0)

    # Zero-out warm-up rows where < 5 active Top-30 coins have 60d history
    valid_cnt = (close.shift(max(horizons)).notna() & univ).sum(axis=1)
    w_1x = w_1x.where(valid_cnt >= 5, 0.0)

    w_vt, _ = apply_causal_vol_target(w_1x, panel, target_ann_vol=target_ann_vol)
    if deadband > 0.0:
        # Simple per-coin deadband without forcing dollar neutrality (TSMOM is directional)
        arr = w_vt.fillna(0.0).to_numpy(dtype=np.float64)
        out = np.zeros_like(arr)
        prev = np.zeros(arr.shape[1], dtype=np.float64)
        for t in range(arr.shape[0]):
            tgt = arr[t]
            cur = np.where((np.abs(tgt) <= 1e-9) | (np.abs(prev) <= 1e-9) | (tgt * prev < 0.0) | (np.abs(tgt - prev) >= deadband), tgt, prev)
            out[t] = cur
            prev = cur
        return pd.DataFrame(out, index=w_vt.index, columns=w_vt.columns)
    return w_vt


# =============================================================================
# SLEEVE 3: POINT-IN-TIME MACRO / LIQUIDITY RISK THROTTLE ON K2-CSMF-v2
# =============================================================================


def _align_point_in_time_series(
    df: pd.DataFrame,
    value_col: str,
    target_days: pd.DatetimeIndex,
) -> pd.Series:
    """Strictly causal point-in-time alignment using `available_ts_ms <= day_close_ts_ms`.

    Uses explicit Timedelta division so both `datetime64[ms, UTC]` and `datetime64[ns, UTC]`
    indexes convert cleanly to Unix epoch milliseconds without unit-assumption bugs.
    """
    d = df[["available_ts_ms", value_col]].dropna().sort_values("available_ts_ms")
    if d.empty:
        return pd.Series(np.nan, index=target_days, dtype=float)
    epoch = pd.Timestamp("1970-01-01", tz="UTC")
    day_close_ms = (((target_days + pd.Timedelta(days=1)) - epoch) // pd.Timedelta(milliseconds=1)).to_numpy(dtype=np.int64)
    avail_ms = d["available_ts_ms"].to_numpy(dtype=np.int64)
    vals = d[value_col].to_numpy(dtype=float)
    pos = np.searchsorted(avail_ms, day_close_ms, side="right") - 1
    out = np.where(pos >= 0, vals[np.clip(pos, 0, len(vals) - 1)], np.nan)
    return pd.Series(out, index=target_days, dtype=float)


def compute_macro_throttled_csmf_weights(
    panel: Dict[str, pd.DataFrame],
    vix_threshold: float = 25.0,
    stress_scale: float = 0.65,
    tradfi_path: Path = TRADFI_PARQUET,
    stable_path: Path = STABLECOINS_PARQUET,
) -> pd.DataFrame:
    """V3-S3: Modulate K2-CSMF-v2 gross leverage strictly causally when VIX spikes & stablecoins contract."""
    w = compute_csmf_panel(panel)["weights"]
    idx = w.index
    if not (tradfi_path.exists() and stable_path.exists()):
        return w

    tradfi = pd.read_parquet(tradfi_path)
    stables = pd.read_parquet(stable_path)
    vix = _align_point_in_time_series(tradfi, "vix", idx)
    stable_usd = _align_point_in_time_series(stables, "stable_total_usd", idx)
    stable_14d = stable_usd.pct_change(14, fill_method=None)

    stress = (vix > float(vix_threshold)) & (stable_14d < 0.0)
    scale = pd.Series(1.0, index=idx, dtype=float).where(~stress, float(stress_scale))
    return w.mul(scale, axis=0)


# =============================================================================
# SLEEVE 1: REAL BINANCE SPOT-PERP DELTA-NEUTRAL CASH-AND-CARRY
# =============================================================================


def _fetch_spot_symbol_history(sym: str, start_ms: int, end_ms: int) -> Optional[pd.DataFrame]:
    rows: List[Dict[str, Any]] = []
    cur = int(start_ms)
    while cur < end_ms:
        kl = _http_get_json(
            "https://api.binance.com/api/v3/klines",
            {"symbol": sym, "interval": "1d", "startTime": cur, "endTime": end_ms, "limit": 1000},
        )
        if not isinstance(kl, list) or not kl:
            break
        for k in kl:
            ot = int(k[0])
            if ot >= end_ms:
                break
            rows.append(
                {
                    "symbol": sym,
                    "open_ts": ot,
                    "spot_open": float(k[1]),
                    "spot_high": float(k[2]),
                    "spot_low": float(k[3]),
                    "spot_close": float(k[4]),
                    "spot_quote_volume": float(k[7]),
                }
            )
        last_ot = int(kl[-1][0])
        if last_ot <= cur or len(kl) < 1000:
            break
        cur = last_ot + 86_400_000
    if not rows:
        return None
    df = pd.DataFrame(rows).drop_duplicates("open_ts").sort_values("open_ts")
    df["day_utc"] = pd.to_datetime(df["open_ts"], unit="ms", utc=True)
    return df


def fetch_spot_parquet(
    start_date: str = DISCOVERY_START,
    end_date: str = DISCOVERY_END,
    out_path: Path = fetched_path(SPOT_DISCOVERY_FILE),
    symbols: Tuple[str, ...] = SPOT_PERP_UNIVERSE,
) -> Path:
    """Download real historical Binance Spot daily bars (public API, 0 CU) for honest Spot-Perp basis testing."""
    start_ms = int(pd.Timestamp(start_date, tz="UTC").timestamp() * 1000)
    end_ms = int((pd.Timestamp(end_date, tz="UTC") + pd.Timedelta(days=1)).timestamp() * 1000)
    frames: List[pd.DataFrame] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_fetch_spot_symbol_history, s, start_ms, end_ms) for s in symbols]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res is not None:
                frames.append(res)
    if not frames:
        raise RuntimeError("Failed to download Binance Spot daily klines.")
    df = pd.concat(frames, ignore_index=True).sort_values(["symbol", "day_utc"]).reset_index(drop=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(out_path, index=False)
    return out_path


def compute_spot_perp_weights(
    perp_panel: Dict[str, pd.DataFrame],
    spot_close: pd.DataFrame,
    enter_fund_ann: float = 0.12,
    exit_fund_ann: float = 0.02,
    max_coin_weight: float = 0.20,
) -> pd.DataFrame:
    """Strictly causal Long-Spot / Short-Perp carry allocation weights w in [0, 1] (per coin capital share).

    - Enters cash-and-carry when trailing 5d annualized funding >= `enter_fund_ann` AND perp-spot basis >= -0.002.
    - Holds while trailing 5d annualized funding >= `exit_fund_ann`.
    - Scales by funding attractiveness inside eligible liquid spot+perp coins, capped at `max_coin_weight` per coin
      and <= 1.0 total capital (no leverage needed; 0.5x Spot + 0.5x Short Perp = 1.0x capital utilization, or 1.0x notional
      using portfolio margin / 2x perp collateral -> we model conservative 1x capital = 0.5x spot + 0.5x short perp notional!).
    """
    common_syms = [s for s in perp_panel["close"].columns if s in spot_close.columns]
    if not common_syms:
        return pd.DataFrame(0.0, index=perp_panel["close"].index, columns=perp_panel["close"].columns)

    idx = perp_panel["close"].index
    p_close = perp_panel["close"][common_syms].reindex(idx)
    s_close = spot_close[common_syms].reindex(idx)
    fund = perp_panel["fund"][common_syms].reindex(idx).fillna(0.0)
    univ = perp_panel["univ"][common_syms].reindex(idx).fillna(False) & p_close.notna() & s_close.notna()

    fund5_ann = fund.rolling(5, min_periods=3).mean() * 365.0
    basis = (p_close / s_close - 1.0).fillna(0.0)

    n_days, n_syms = len(idx), len(common_syms)
    f_arr = fund5_ann.to_numpy(dtype=np.float64)
    b_arr = basis.to_numpy(dtype=np.float64)
    u_arr = univ.to_numpy(dtype=bool)

    state = np.zeros(n_syms, dtype=np.int8)
    w_arr = np.zeros((n_days, n_syms), dtype=np.float64)

    for t in range(n_days):
        for j in range(n_syms):
            if not u_arr[t, j] or not np.isfinite(f_arr[t, j]):
                state[j] = 0
                continue
            if state[j] == 1 and f_arr[t, j] < exit_fund_ann:
                state[j] = 0
            elif state[j] == 0 and f_arr[t, j] >= enter_fund_ann and b_arr[t, j] >= -0.002:
                state[j] = 1
        active = (state == 1) & u_arr[t]
        if active.any():
            # Score-tilt by positive funding strength, cap per coin at max_coin_weight, sum <= 1.0
            raw = np.where(active, np.clip(f_arr[t], 0.01, 1.0), 0.0)
            s_raw = raw.sum()
            if s_raw > 0:
                w = raw / s_raw
                w = np.minimum(w, max_coin_weight)
                # Conservative 1x capital (0.50 notional Spot + 0.50 notional Short Perp = 0.50 effective funding notional)
                # Wait: we store `notional_per_equity` = 0.50 * w_capital (so 100% deployed -> 0.50 notional short perp + 0.50 spot, zero liquidation risk!)
                w_arr[t] = w * 0.50

    return pd.DataFrame(w_arr, index=idx, columns=common_syms)


def run_spot_perp_backtest(
    notional_weights: pd.DataFrame,
    perp_panel: Dict[str, pd.DataFrame],
    spot_close: pd.DataFrame,
    start_date: str = DISCOVERY_START,
    end_date: str = DISCOVERY_END,
    fee_bps_rt_per_leg: float = 14.0,
    delay_days: int = 0,
    winsor_fund: Optional[float] = None,
) -> pd.DataFrame:
    """Exact real Spot-Perp Cash-and-Carry backtest (Long Spot + Short Perp, 2-leg fees + exact basis + real funding).

    Daily return on unit notional `w_t`:
      price_pnl = w_t * (spot_next_ret - perp_next_ret)   # exact basis convergence/divergence!
      fund_pnl  = +w_t * perp_next_fund                   # short perp receives positive funding
      fee_pnl   = -|dw_t| * 2 * (fee_bps_rt_per_leg / 2)  # pays fee on BOTH spot and perp legs!
    """
    syms = list(notional_weights.columns)
    idx = perp_panel["close"].index
    start_ts = pd.Timestamp(start_date, tz="UTC")
    end_ts = pd.Timestamp(end_date, tz="UTC")
    sub_idx = idx[(idx >= start_ts) & (idx <= end_ts)]

    w_all = notional_weights.shift(delay_days).fillna(0.0) if delay_days > 0 else notional_weights.fillna(0.0)
    w = w_all.reindex(index=sub_idx, columns=syms).fillna(0.0)

    s_px = spot_close.reindex(index=idx, columns=syms)
    spot_next_ret = (s_px.shift(-1) / s_px - 1.0).reindex(sub_idx).fillna(0.0)
    perp_next_ret = perp_panel["next_ret"].reindex(index=sub_idx, columns=syms).fillna(0.0)
    perp_next_fund = perp_panel["next_fund"].reindex(index=sub_idx, columns=syms).fillna(0.0)
    if winsor_fund is not None:
        perp_next_fund = perp_next_fund.clip(-winsor_fund, winsor_fund)
    next_delist = perp_panel["next_delist"].reindex(index=sub_idx, columns=syms).fillna(False)

    dw = w.diff().abs()
    if len(dw) > 0:
        dw.iloc[0] = w.iloc[0].abs()
    turnover = dw.sum(axis=1)

    # Exact delta-neutral basis PnL: Long Spot - Short Perp
    price_pnl = (w * (spot_next_ret - perp_next_ret)).sum(axis=1)
    fund_pnl = (w * perp_next_fund).sum(axis=1)
    # Two legs traded per unit notional (Spot + Perp), so 1-way change pays 2 * half_fee = full fee_bps_rt_per_leg!
    fee_pnl = -turnover * (fee_bps_rt_per_leg / 10000.0)
    delist_pnl = -(w.abs() * next_delist.astype(float)).sum(axis=1) * 0.02
    net_pnl = price_pnl + fund_pnl + fee_pnl + delist_pnl

    btc_next = perp_panel["next_ret"]["BTCUSDT"].reindex(sub_idx).fillna(0.0) if "BTCUSDT" in perp_panel["next_ret"].columns else pd.Series(0.0, index=sub_idx)
    eq = (1.0 + net_pnl).cumprod()
    dd = eq / eq.cummax() - 1.0

    return pd.DataFrame(
        {
            "net": net_pnl,
            "price": price_pnl,
            "fund": fund_pnl,
            "fee": fee_pnl,
            "delist": delist_pnl,
            "turnover": turnover * 2.0,
            "gross": w.abs().sum(axis=1) * 2.0,
            "net_exp": pd.Series(0.0, index=sub_idx),
            "n_long": (w > 1e-6).sum(axis=1),
            "n_short": (w > 1e-6).sum(axis=1),
            "equity": eq,
            "drawdown": dd,
            "btc_next": btc_next,
        },
        index=sub_idx,
    )


def verify_spot_perp_sleeve(
    perp_panel: Dict[str, pd.DataFrame],
    spot_parquet: Path = SPOT_DISCOVERY_PARQUET,
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    record_to_ledger: bool = True,
) -> Dict[str, Any]:
    """Run full Clock A anti-overfit verification on real Spot-Perp Cash-and-Carry (2020-2024 ONLY)."""
    if not spot_parquet.exists():
        spot_parquet = fetch_spot_parquet(DISCOVERY_START, DISCOVERY_END, fetched_path(spot_parquet.name))

    spot_df = pd.read_parquet(spot_parquet)
    spot_df["day_utc"] = pd.to_datetime(spot_df["day_utc"], utc=True)
    spot_df = spot_df[spot_df["day_utc"] <= pd.Timestamp(DISCOVERY_END, tz="UTC")]
    spot_close = spot_df.pivot(index="day_utc", columns="symbol", values="spot_close").sort_index()

    # Gate 1: Strict 1e-12 causality check across both cutoffs
    w_full = compute_spot_perp_weights(perp_panel, spot_close)
    max_diff = 0.0
    checks = []
    for cut_str in ("2022-06-30", "2023-12-31"):
        cut = pd.Timestamp(cut_str, tz="UTC")
        sub_p = {k: (v.loc[v.index <= cut].copy() if isinstance(v, pd.DataFrame) else v) for k, v in perp_panel.items()}
        sub_s = spot_close.loc[spot_close.index <= cut].copy()
        w_t = compute_spot_perp_weights(sub_p, sub_s)
        w_ref = w_full.loc[w_full.index <= cut].reindex(index=w_t.index, columns=w_t.columns).fillna(0.0)
        diff = float((w_t - w_ref).abs().to_numpy().max())
        max_diff = max(max_diff, diff)
        checks.append({"cutoff": cut_str, "max_abs_diff": diff, "pass": diff <= 1e-12})
    causality_pass = all(c["pass"] for c in checks)

    # Backtests on 2020-2024
    bt14 = run_spot_perp_backtest(w_full, perp_panel, spot_close, DISCOVERY_START, DISCOVERY_END, fee_bps_rt_per_leg=14.0)
    bt30 = run_spot_perp_backtest(w_full, perp_panel, spot_close, DISCOVERY_START, DISCOVERY_END, fee_bps_rt_per_leg=30.0)
    bt_delay = run_spot_perp_backtest(w_full, perp_panel, spot_close, DISCOVERY_START, DISCOVERY_END, fee_bps_rt_per_leg=14.0, delay_days=1)
    bt_winsor = run_spot_perp_backtest(w_full, perp_panel, spot_close, DISCOVERY_START, DISCOVERY_END, fee_bps_rt_per_leg=14.0, winsor_fund=0.005)

    s14, s30, s_del, s_win = summarize_backtest(bt14), summarize_backtest(bt30), summarize_backtest(bt_delay), summarize_backtest(bt_winsor)

    # Compare vs K2-CSMF-v2 baseline
    base_w = compute_csmf_panel(perp_panel)["weights"]
    base_bt = run_backtest(base_w, perp_panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT)
    base_sum = summarize_backtest(base_bt)

    corr_vs_base = float(bt14["net"].corr(base_bt["net"])) if bt14["net"].std() > 0 else 0.0
    blend_ret = combine_fixed_inverse_vol(base_bt["net"], bt14["net"])
    blend_df = base_bt.copy()
    blend_df["net"] = blend_ret
    blend_sum = summarize_backtest(blend_df)

    ledger = load_ledger(ledger_path)
    trials = cumulative_trials(ledger)
    dsr_v3 = compute_deflated_sharpe_ratio(bt14["net"], n_trials=max(1, trials["v3_sleeve_trials"] + 1))

    gate2 = bool(s14["sharpe"] > 0.70 and dsr_v3["dsr_prob"] >= 0.90)
    gate3 = bool(s30["sharpe"] > 0.50 and s_win["total_return"] > 0.0)
    gate4 = bool(
        abs(corr_vs_base) < 0.35
        and blend_sum["sharpe"] > base_sum["sharpe"]
        and blend_sum["max_dd"] >= base_sum["max_dd"] - 0.005
    )
    verdict = "PROMOTED_FOR_OOS_CHECK" if (causality_pass and gate2 and gate3 and gate4) else "REJECTED_CLOCK_A"

    if record_to_ledger:
        append_ledger(
            {
                "id": "V3-S1-SPOT-PERP",
                "date": pd.Timestamp.now(tz="UTC").strftime("%Y-%m-%d"),
                "family": "delta_neutral_spot_perp_carry",
                "name": "Delta-Neutral Spot-Perp Cash-and-Carry (Top-30 Liquid Spot Majors)",
                "counterparty": "leveraged retail perp longs paying positive funding",
                "mode": "sleeve",
                "trials_consumed": 1,
                "status": verdict,
                "sharpe_14bps": s14["sharpe"],
                "sharpe_30bps": s30["sharpe"],
                "max_dd_14bps": s14["max_dd"],
                "dsr_prob_v3": dsr_v3["dsr_prob"],
                "corr_vs_csmf_v2": round(corr_vs_base, 4),
                "blend_sharpe": blend_sum["sharpe"],
                "blend_max_dd": blend_sum["max_dd"],
                "gates": {
                    "gate1_causality": causality_pass,
                    "gate2_discovery_dsr": gate2,
                    "gate3_hostile_stress": gate3,
                    "gate4_marginal_portfolio": gate4,
                },
            },
            ledger_path,
        )

    return {
        "id": "V3-S1-SPOT-PERP",
        "verdict": verdict,
        "spot_symbols_loaded": len(spot_close.columns),
        "causality": {"pass": causality_pass, "max_abs_diff": max_diff, "checks": checks},
        "gates": {
            "gate1_causality": causality_pass,
            "gate2_discovery_dsr": gate2,
            "gate3_hostile_stress": gate3,
            "gate4_marginal_portfolio": gate4,
        },
        "metrics_2020_2024": {"base_14bps": s14, "stress_30bps": s30, "delay_1d": s_del, "winsor_fund": s_win},
        "dsr_v3": dsr_v3,
        "portfolio_comparison": {
            "corr_vs_csmf_v2": round(corr_vs_base, 4),
            "csmf_v2_14bps": {"sharpe": base_sum["sharpe"], "cagr": base_sum["cagr"], "max_dd": base_sum["max_dd"]},
            "blend_50_50_inv_vol": {"sharpe": blend_sum["sharpe"], "cagr": blend_sum["cagr"], "max_dd": blend_sum["max_dd"]},
        },
    }


# =============================================================================
# CLOCK A RUNNER
# =============================================================================


def run_all_perp_candidates(
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    record_to_ledger: bool = True,
) -> List[Dict[str, Any]]:
    panel = load_discovery_panel()
    base_w = compute_csmf_panel(panel)["weights"]
    base_bt_14 = run_backtest(base_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT)
    base_bt_30 = run_backtest(base_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=STRESS_FEE_BPS_RT)

    candidates = [
        (
            HypothesisSpec(
                id="V3-S0A-DEADBAND",
                name="K2-CSMF-v2 + Causal 2.5% Rebalance Deadband",
                family="csmf_execution_alpha",
                counterparty="unnecessary spread-crossing on tiny daily weight wiggles",
                mechanism="Suppress same-side weight adjustments < 2.5% while preserving entries, exits, and dollar-neutrality.",
                mode="upgrade",
                params={"deadband": 0.025, "max_net_drift": 0.02},
            ),
            lambda p: compute_csmf_deadband_weights(p, deadband=0.025),
        ),
        (
            HypothesisSpec(
                id="V3-S0B-CONCAVE",
                name="K2-CSMF-v2 + Concave Funding Cap (+/-0.25%/d) + 2.5% Deadband",
                family="csmf_execution_alpha",
                counterparty="distressed extreme negative-funding short-squeeze traps",
                mechanism="Clip extreme daily funding before carry ranking so distressed squeeze coins don't distort carry.",
                mode="upgrade",
                params={"fund_clip_daily": 0.0025, "deadband": 0.025},
            ),
            lambda p: compute_csmf_concave_carry_weights(p, fund_clip_daily=0.0025, deadband=0.025),
        ),
        (
            HypothesisSpec(
                id="V3-S2-VOL-TSMOM",
                name="Vol-Managed Multi-Horizon (14/28/60d) Carry-Throttled TSMOM",
                family="vol_managed_tsmom",
                counterparty="slow institutional & retail trend under-reaction in directional regimes",
                mechanism="Smooth 14/28/60d risk-adjusted TSMOM on Top-30 with 0.5x crowded-funding throttle and 15% fast/slow vol target.",
                mode="sleeve",
                params={"horizons": (14, 28, 60), "fund_throttle_ann": 0.30, "vol_target": 0.15, "deadband": 0.02},
            ),
            lambda p: compute_vol_tsmom_weights(p),
        ),
        (
            HypothesisSpec(
                id="V3-S3-MACRO-THROTTLE",
                name="K2-CSMF-v2 + Point-in-Time VIX/Stablecoin Liquidity Risk Throttle",
                family="macro_liquidity_overlay",
                counterparty="macro liquidity crunches compressing cross-sectional dispersion",
                mechanism="Scale K2-CSMF-v2 gross leverage to 0.65x when point-in-time VIX > 25 and 14d stablecoin supply contracts.",
                mode="upgrade",
                params={"vix_threshold": 25.0, "stress_scale": 0.65},
            ),
            lambda p: compute_macro_throttled_csmf_weights(p),
        ),
    ]

    results: List[Dict[str, Any]] = []
    for spec, fn in candidates:
        res = verify_candidate_weights(
            spec=spec,
            compute_weights_fn=fn,
            panel=panel,
            ledger_path=ledger_path,
            record_to_ledger=record_to_ledger,
            baseline_bt_14=base_bt_14,
            baseline_bt_30=base_bt_30,
        )
        results.append(res)
    return results


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Quant Engine v3 Sleeves — Clock A Research Runner")
    ap.add_argument("--no-record", action="store_true", help="Do not append results to research_ledger.jsonl")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("run-clock-a", help="Verify S0A, S0B, S2, S3 on 2020-2024 through Clock A verifier")
    sub.add_parser("fetch-spot", help="Download real 2020-2024 Binance Spot daily bars (0 CU)")
    sub.add_parser("run-spot-perp", help="Verify Sleeve 1 (Spot-Perp Cash-and-Carry) on 2020-2024")
    args = ap.parse_args(argv)

    if args.cmd == "run-clock-a":
        res = run_all_perp_candidates(record_to_ledger=not args.no_record)
        compact = [
            {
                "id": r["hypothesis"]["id"],
                "mode": r["hypothesis"]["mode"],
                "verdict": r["verdict"],
                "gates": r.get("gates"),
                "sh_14": r.get("metrics_2020_2024", {}).get("base_14bps", {}).get("sharpe"),
                "sh_30": r.get("metrics_2020_2024", {}).get("stress_30bps", {}).get("sharpe"),
                "cagr_14": r.get("metrics_2020_2024", {}).get("base_14bps", {}).get("cagr"),
                "dd_14": r.get("metrics_2020_2024", {}).get("base_14bps", {}).get("max_dd"),
                "turnover": r.get("metrics_2020_2024", {}).get("base_14bps", {}).get("avg_daily_turnover"),
                "dsr_v3": r.get("dsr", {}).get("v3_trials", {}).get("dsr_prob"),
                "corr_vs_v2": r.get("portfolio_comparison", {}).get("corr_vs_csmf_v2"),
                "blend_sh": r.get("portfolio_comparison", {}).get("blend_50_50_inv_vol", {}).get("sharpe"),
                "blend_dd": r.get("portfolio_comparison", {}).get("blend_50_50_inv_vol", {}).get("max_dd"),
            }
            for r in res
        ]
        print(json.dumps(compact, indent=2))
        return 0

    if args.cmd == "fetch-spot":
        p = fetch_spot_parquet(DISCOVERY_START, DISCOVERY_END)
        df = pd.read_parquet(p)
        print(json.dumps({"saved": str(p), "rows": len(df), "symbols": int(df["symbol"].nunique())}, indent=2))
        return 0

    if args.cmd == "run-spot-perp":
        panel = load_discovery_panel()
        res = verify_spot_perp_sleeve(panel, record_to_ledger=not args.no_record)
        print(json.dumps(res, indent=2, default=str))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
