"""Clock A honest, strictly causal backtest of the AMT playbook (2020-01-01..2024-12-31 ONLY).

Run:  python -m quant.amt_backtest run [--coins BTC,ETH,...] [--no-record]
                                      [--out quant/state/amt_backtest_summary.json]

Public API: `run_backtest`, `build_signals`, `simulate_trades`, `compute_metrics`,
`classify_strategy`, `evaluate_verdict`, `seal_ohlcv`, `assert_sealed`, `load_ohlcv_parquet`,
`resample_15m_to_30m`, `load_funding_parquet`, `rolling_value_area`,
`value_area_from_profile`, `va_overlap_pct`, `run_crossover_test`, `main`.
CLI writes the JSON summary to `--out` and appends ONE ledger entry per strategy (`H-AMT-<n>`)
unless `--no-record` is passed.

Data: read-only parquet under ``quant.paths.DATA_DIR`` - ``canonical/<COIN>/perp/15m.parquet``
(``1h.parquet`` is also read for the BTC filter) and ``canonical/<COIN>/derivatives/funding.parquet``
(funding columns are detected defensively at runtime). 30m bars are resampled from 15m and
left-labelled: a 30m bar is kept only when BOTH of its 15m children exist (closed bars only).
Coins: BTC, ETH, SOL, XRP, DOGE, LINK, LTC, BCH (the blue-chip screen; NMR/RIVER/TAO/ZEN excluded).

HARD SEAL: every frame is clipped with ``open_ts < 2025-01-01T00:00Z`` immediately after read
(``seal_ohlcv``) and asserted afterwards (``assert_sealed``). The funding frame is sealed the same
way. No out-of-sample 2025+ file is referenced anywhere in this module.

Strategies - pure functions of the closed-bar history up to bar t; orders fill at the open of bar
t+1; when SL and TP are touched in the same bar the STOP fills first; every strategy shares the
48-bar (24h) time stop so no position runs unbounded:
  A.  AMT_FULL_2STEP       rolling 70% value area (prior N=48 30m bars), VA overlap >= 60%,
                             VAL sweep & reclaim on t-1, step-1 discount + (exhaustion |
                             absorption) on t-1, step-2 confirming bar on t, BTC 1h EMA50 filter,
                             POC-retest fallback. SL strictly below VAL (below POC on the retest
                             model), TP at VAH. Mirror for shorts.
  B1. SWEEP_VOL            prior 20-bar low/high sweep + reclaim + volume > 1.5x mean.
  B2. BREAKOUT_VOL         close beyond the prior 20-bar range + volume > 1.5x mean.
  B3. OB_FVG_CHOCH_VOL     order block + 3-bar fair value gap + change of character + volume:
                               * Order block: the last opposite-colour candle before the impulse
                                 candle t-1 (bar t-2 bearish for a bullish signal, bullish for a
                                 bearish signal) - the supply/demand candle the impulse left behind.
                               * 3-bar fair value gap: low[t] > high[t-2] (bullish) or
                                 high[t] < low[t-2] (bearish) - a price band nobody traded twice.
                               * Change of character (CHoCH): a 4-bar fractal reversal at t-2 (a
                                 swing low/high whose extreme beats its 2 neighbours on each side)
                                 OR a close breaking the prior 10 bars' extreme.
                               * Volume: volume[t] > mean(volume, prior 20 bars).
  B4. EMA9_CROSS_VOL       close crosses EMA9 + volume > prior 20-bar mean (simplicity bar).
  B* exits: SL 1 ATR14, TP 2 ATR14, time stop 48 bars (symmetric for longs and shorts).

Costs: every strategy runs at 14 bps and 30 bps round-trip, plus funding drag from
``derivatives/funding.parquet`` over the holding window (a long pays positive funding, a short
receives it). A coin whose funding is missing is logged, charged 0.0 and flagged in the output
(``funding_missing_coins``, ``funding_missing_flag``).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from quant.paths import DATA_DIR, LEDGER_PATH, STATE_DIR  # noqa: E402
from quant.quant_alpha_engine import BASE_FEE_BPS_RT, STRESS_FEE_BPS_RT  # noqa: E402
from quant.rsi_verifier import (  # noqa: E402
    append_ledger,
    compute_deflated_sharpe_ratio,
    cumulative_trials,
    load_ledger,
)

# ─── FROZEN CONSTANTS (pre-registered, never tuned on the data) ─────────────
DISCOVERY_START, DISCOVERY_END = "2020-01-01", "2024-12-31"
SEAL_TS_MS = int(pd.Timestamp("2025-01-01T00:00:00Z").timestamp() * 1000)
BAR_MS = 1_800_000
COINS: Tuple[str, ...] = ("BTC", "ETH", "SOL", "XRP", "DOGE", "LINK", "LTC", "BCH")
DEFAULT_OUT = STATE_DIR / "amt_backtest_summary.json"
FEE_SCENARIOS: Tuple[float, ...] = (BASE_FEE_BPS_RT, STRESS_FEE_BPS_RT)  # 14 and 30 bps round-trip
VA_LOOKBACK, VA_VOLUME_PCT, VA_BINS, VA_OVERLAP_MIN_PCT = 48, 0.70, 48, 60.0
ATR_PERIOD, BTC_EMA_PERIOD_1H, POC_RETEST_ATR = 14, 50, 1.5
EXIT_SL_ATR, EXIT_TP_ATR, EXIT_TIME_STOP_BARS, RISK_PER_TRADE = 1.0, 2.0, 48, 0.01
STRATEGY_IDS: Tuple[str, ...] = ("AMT_FULL_2STEP", "SWEEP_VOL", "BREAKOUT_VOL", "OB_FVG_CHOCH_VOL", "EMA9_CROSS_VOL")
YEAR_LABELS: Tuple[str, ...] = ("2020", "2021", "2022", "2023", "2024")
CAUSALITY_TOL, FAMILY = 1e-12, "amt_orderflow_intraday"
_REQUIRED_15M_COLS = ("open_ts", "open", "high", "low", "close", "volume", "taker_buy_base")
_TAKER_ALIASES = ("taker_buy_base_asset_volume", "taker_buy_volume", "taker_buy")


# ─── DATA LOADING + HARD 2025 SEAL ─────────────────────────────────────────
class SealViolationError(ValueError):
    """Raised if a row at/after 2025-01-01T00:00Z somehow survives the seal."""


def assert_sealed(df: pd.DataFrame, seal_ms: int = SEAL_TS_MS) -> None:
    """Assert no row has ``open_ts >= seal_ms``; raise ``SealViolationError`` otherwise."""
    if df is None or len(df) == 0:
        return
    if "open_ts" not in df.columns:
        raise SealViolationError("frame has no 'open_ts' column, cannot verify the 2025 seal")
    mx = int(pd.to_numeric(df["open_ts"]).max())
    if mx >= seal_ms:
        raise SealViolationError(f"2025 seal breached: max open_ts {mx} >= {seal_ms}")


def seal_ohlcv(df: pd.DataFrame, seal_ms: int = SEAL_TS_MS) -> pd.DataFrame:
    """Drop every row with ``open_ts >= 2025-01-01T00:00Z`` and assert the seal held.

    Applied IMMEDIATELY after read and BEFORE any coercion, sorting or resampling so a 2025 row
    can never reach a derived feature or a strategy function.
    """
    if "open_ts" not in df.columns:
        raise SealViolationError("OHLCV frame is missing the mandatory 'open_ts' column")
    ts = pd.to_numeric(df["open_ts"], errors="coerce")
    out = df.loc[ts.fillna(seal_ms) < seal_ms].copy()
    assert_sealed(out, seal_ms=seal_ms)
    return out


def load_ohlcv_parquet(path: Path, seal_ms: int = SEAL_TS_MS, require_taker: bool = True) -> pd.DataFrame:
    """Read a canonical OHLCV parquet and apply the hard 2025 seal immediately."""
    if not path.exists():
        raise FileNotFoundError(f"missing parquet: {path}")
    sealed = seal_ohlcv(pd.read_parquet(path), seal_ms=seal_ms)
    if "taker_buy_base" not in sealed.columns:
        alias = next((c for c in _TAKER_ALIASES if c in sealed.columns), None)
        if alias is not None:
            sealed["taker_buy_base"] = sealed[alias]
    need = [c for c in _REQUIRED_15M_COLS if (require_taker or c != "taker_buy_base")]
    missing = [c for c in need if c not in sealed.columns]
    if missing:
        raise ValueError(f"{path} missing required columns: {missing}")
    sealed["open_ts"] = pd.to_numeric(sealed["open_ts"]).astype("int64")
    for c in need[1:]:
        sealed[c] = pd.to_numeric(sealed[c], errors="coerce").astype("float64")
    sealed = sealed.dropna(subset=["open", "high", "low", "close"])
    sealed = sealed.sort_values("open_ts").drop_duplicates(subset=["open_ts"], keep="last")
    out = sealed.reset_index(drop=True)
    assert_sealed(out, seal_ms=seal_ms)
    return out


def resample_15m_to_30m(df15: pd.DataFrame) -> pd.DataFrame:
    """Aggregate closed 15m bars into left-labelled 30m bars (closed bars only).

    A 30m bar is emitted only when BOTH of its 15m children exist, so a partially formed last bar
    of the file is dropped. Adds ``delta = 2 * taker_buy_base - volume``.
    """
    if df15.empty:
        return df15.copy()
    d = df15.sort_values("open_ts").copy()
    d["_bucket"] = ((d["open_ts"] // BAR_MS) * BAR_MS).astype("int64")
    grp = d.groupby("_bucket", sort=True)
    out = pd.DataFrame(
        {
            "open_ts": grp["open_ts"].min(), "open": grp["open"].first(), "high": grp["high"].max(),
            "low": grp["low"].min(), "close": grp["close"].last(), "volume": grp["volume"].sum(),
            "taker_buy_base": grp["taker_buy_base"].sum(), "_n": grp["open_ts"].count(),
        }
    ).reset_index(drop=True)
    out = out.loc[out["_n"] >= 2].drop(columns=["_n"]).reset_index(drop=True)
    out["delta"] = 2.0 * out["taker_buy_base"] - out["volume"]
    return out


def _dt_ns(dts: pd.Series) -> np.ndarray:
    """Datetime series -> int64 nanoseconds (robust across pandas datetime resolutions)."""
    idx = pd.DatetimeIndex(dts)
    try:
        idx = idx.as_unit("ns")  # pandas >= 2.0 may hold s/ms/us
    except Exception:  # pandas < 2.0 is always ns already
        pass
    return idx.asi8


def _parse_ts_ms(s: pd.Series) -> pd.Series:
    """Coerce a timestamp column to epoch milliseconds (int s/ms/us/ns or datetimes/strings)."""
    try:
        num = pd.to_numeric(s, errors="coerce")
    except Exception:
        num = pd.Series(np.nan, index=s.index, dtype="float64")
    if num.notna().any() and not pd.api.types.is_datetime64_any_dtype(s):
        mx = float(num.max())
        if mx >= 1e17:  # nanoseconds
            return num / 1e6
        if mx >= 1e14:  # microseconds
            return num / 1000.0
        return num * 1000.0 if mx < 1e11 else num  # seconds vs milliseconds
    dts = pd.to_datetime(s, utc=True, errors="coerce")
    out = pd.Series(np.nan, index=s.index, dtype="float64")
    if dts.notna().any():
        out[dts.notna()] = _dt_ns(dts[dts.notna()]) / 1e6
    return out


def load_funding_parquet(path: Path, seal_ms: int = SEAL_TS_MS) -> Tuple[pd.DataFrame, Optional[str]]:
    """Read funding defensively. Returns ``(frame[ts_ms, rate], missing_reason_or_None)``."""
    empty = pd.DataFrame({"ts_ms": pd.Series(dtype="int64"), "rate": pd.Series(dtype="float64")})
    if not path.exists():
        return empty, f"missing file: {path}"
    try:
        raw = pd.read_parquet(path)
    except Exception as exc:  # a corrupt/unreadable parquet must not kill the run
        return empty, f"unreadable parquet: {exc}"
    if raw.empty:
        return empty, "empty funding file"
    cols_lower = {str(c).lower(): c for c in raw.columns}
    ts_keys = ("funding_time", "funding_time_ms", "ts_ms", "open_ts", "timestamp", "ts", "time", "calc_time", "date")
    rate_keys = ("funding_rate", "fundingrate", "rate", "funding", "last_funding_rate")
    ts_col = next((cols_lower[k] for k in ts_keys if k in cols_lower), None)
    rate_col = next((cols_lower[k] for k in rate_keys if k in cols_lower), None)
    if ts_col is None:
        ts_col = next((c for c in raw.columns if any(w in str(c).lower() for w in ("time", "ts", "date"))), None)
    if rate_col is None:
        rate_col = next((c for c in raw.columns if any(w in str(c).lower() for w in ("fund", "rate"))), None)
    if ts_col is None or rate_col is None:
        return empty, f"unrecognised columns: {list(raw.columns)[:8]}"
    ts = _parse_ts_ms(raw[ts_col])
    if ts.notna().sum() == 0:
        return empty, f"unparseable timestamp column: {ts_col}"
    out = pd.DataFrame({"ts_ms": ts, "rate": pd.to_numeric(raw[rate_col], errors="coerce")})
    out = out.dropna(subset=["ts_ms", "rate"])
    out = out.loc[out["ts_ms"] < seal_ms]  # HARD SEAL applies to funding too
    out = out.sort_values("ts_ms").drop_duplicates(subset=["ts_ms"], keep="last").reset_index(drop=True)
    if out.empty:
        return empty, "no usable funding rows before the 2025 seal"
    out["ts_ms"] = out["ts_ms"].astype("int64")
    return out, None


# ─── INDICATORS (STRICTLY CAUSAL) ──────────────────────────────────────────
def _cols(df: pd.DataFrame, names: Tuple[str, ...]) -> Tuple[np.ndarray, ...]:
    return tuple(df[c].to_numpy(dtype=float) for c in names)


def _prior_roll(arr: np.ndarray, window: int, how: str) -> np.ndarray:
    """Rolling stat over the PRIOR `window` bars (excludes bar t) -> strictly causal."""
    r = pd.Series(arr).shift(1).rolling(window, min_periods=window)
    return (r.min() if how == "min" else (r.max() if how == "max" else r.mean())).to_numpy(dtype=float)


def causal_atr(df: pd.DataFrame, period: int = ATR_PERIOD) -> np.ndarray:
    """Causal ATR: simple mean of true range over the last `period` closed bars."""
    high, low, close = _cols(df, ("high", "low", "close"))
    if len(close) == 0:
        return np.array([], dtype=float)
    prev_close = np.concatenate(([close[0]], close[:-1]))
    tr = np.maximum(high - low, np.maximum(np.abs(high - prev_close), np.abs(low - prev_close)))
    return pd.Series(tr).rolling(period, min_periods=period).mean().to_numpy(dtype=float)


def causal_ema(values: pd.Series, span: int) -> pd.Series:
    """Causal EWMA (``adjust=False`` => recursive in values <= t)."""
    return values.ewm(span=span, adjust=False, min_periods=span).mean()


def value_area_from_profile(
    profile: np.ndarray, edges: np.ndarray, vol_pct: float = VA_VOLUME_PCT
) -> Tuple[float, float, float]:
    """Return ``(poc, vah, val)`` for one price histogram.

    POC = centre of the highest-volume bin (ties -> lowest bin). The value area expands from the
    POC into the richer neighbouring bin (ties -> above) until it holds ``vol_pct`` of total volume.
    """
    prof, ed = np.asarray(profile, dtype=float), np.asarray(edges, dtype=float)
    nan3 = (float("nan"), float("nan"), float("nan"))
    if prof.size == 0 or ed.size != prof.size + 1:
        return nan3
    total = float(prof.sum())
    if not np.isfinite(total) or total <= 0.0:
        return nan3
    poc_i = int(np.argmax(prof))
    target, lo_i, hi_i, area = total * vol_pct, poc_i, poc_i, float(prof[poc_i])
    while area < target and (lo_i > 0 or hi_i < prof.size - 1):
        below = float(prof[lo_i - 1]) if lo_i > 0 else -1.0
        above = float(prof[hi_i + 1]) if hi_i < prof.size - 1 else -1.0
        if above >= below:
            hi_i += 1
            area += float(prof[hi_i])
        else:
            lo_i -= 1
            area += float(prof[lo_i])
    return (float(0.5 * (ed[poc_i] + ed[poc_i + 1])), float(ed[hi_i + 1]), float(ed[lo_i]))


def rolling_value_area(
    high: np.ndarray, low: np.ndarray, close: np.ndarray, volume: np.ndarray,
    lookback: int = VA_LOOKBACK, vol_pct: float = VA_VOLUME_PCT, bins: int = VA_BINS,
    mask: Optional[np.ndarray] = None,
) -> Dict[str, np.ndarray]:
    """Value area / POC over the PRIOR `lookback` bars (excluding bar t) for each bar t.

    Bar t's value area uses only bars ``t-lookback .. t-1``, so it is a pure function of bars <= t-1
    (zero lookahead). Each bar's volume is spread over its high-low range, exactly as the shipped
    profile does (`crates/august-core/src/market.rs` > `build_volume_profile`, 48 bins); putting it
    all in the close's bin leaves empty bins, whose ties always grew the area upward.
    With `mask`, only masked rows are computed (pure speed optimisation, no change of result).
    """
    n = len(close)
    poc, vah, val = (np.full(n, np.nan) for _ in range(3))
    if n <= lookback:
        return {"poc": poc, "vah": vah, "val": val}
    idxs = range(lookback, n) if mask is None else np.nonzero(np.asarray(mask, dtype=bool))[0]
    for t in idxs:
        t = int(t)
        if t < lookback:
            continue
        h, l = high[t - lookback : t], low[t - lookback : t]
        c, v = close[t - lookback : t], volume[t - lookback : t]
        span = h - l
        lo, hi = float(np.min(l)), float(np.max(h))
        if not np.isfinite(lo) or not np.isfinite(hi) or hi <= lo:
            continue
        edges = np.linspace(lo, hi, bins + 1)
        overlap = np.minimum(h[:, None], edges[None, 1:]) - np.maximum(l[:, None], edges[None, :-1])
        share = np.clip(overlap, 0.0, None) / np.where(span > 0.0, span, 1.0)[:, None]
        prof = (v[:, None] * share).sum(axis=0)
        flat = span <= 0.0  # a zero-range bar has no width to spread over
        if flat.any():
            bidx = np.clip(np.searchsorted(edges, c[flat], side="right") - 1, 0, bins - 1)
            prof += np.bincount(bidx, weights=v[flat], minlength=bins)
        poc[t], vah[t], val[t] = value_area_from_profile(prof, edges, vol_pct=vol_pct)
    return {"poc": poc, "vah": vah, "val": val}


def va_overlap_pct(prev_val: float, prev_vah: float, cur_val: float, cur_vah: float) -> float:
    """Value-area overlap percentage: intersection / union * 100."""
    if not np.all(np.isfinite([prev_val, prev_vah, cur_val, cur_vah])):
        return float("nan")
    inter = max(0.0, min(prev_vah, cur_vah) - max(prev_val, cur_val))
    union = max(prev_vah, cur_vah) - min(prev_val, cur_val)
    return 0.0 if union <= 0.0 else 100.0 * inter / union


# ─── SIGNAL GENERATORS (PURE FUNCTIONS OF HISTORY <= t) ────────────────────
@dataclass
class SignalSet:
    """Signed entry signals (``+1`` long, ``-1`` short, ``0`` none) plus stop/target levels."""

    entry: np.ndarray
    sl: np.ndarray
    tp: np.ndarray
    time_stop_bars: int = EXIT_TIME_STOP_BARS
    extras: Dict[str, Any] = field(default_factory=dict)


def _volume_tier(volume: np.ndarray, mean_win: int = VA_LOOKBACK) -> np.ndarray:
    """0=low (<0.75x), 1=average, 2=high (>=1.5x), 3=extreme_high (>=3x) vs prior mean; -1 warmup."""
    mean_v = pd.Series(volume).shift(1).rolling(mean_win, min_periods=20).mean().to_numpy(dtype=float)
    ratio = np.where(mean_v > 0.0, volume / mean_v, np.nan)
    tier = np.full(len(volume), -1, dtype=np.int8)
    ok = np.isfinite(ratio)
    if ok.any():
        tier[ok] = np.digitize(ratio[ok], np.array([0.75, 1.5, 3.0])).astype(np.int8)
    return tier


def _bracket_signals(df: pd.DataFrame, long_ok: np.ndarray, short_ok: np.ndarray, atr: np.ndarray) -> SignalSet:
    """Symmetric bracket builder: SL 1 ATR from the signal close, TP 2 ATR from the signal close."""
    close = _cols(df, ("close",))[0]
    valid = np.isfinite(atr) & (atr > 0.0)
    lo = np.asarray(long_ok, dtype=bool) & valid
    sh = np.asarray(short_ok, dtype=bool) & valid & ~lo
    sig = np.where(lo, 1, np.where(sh, -1, 0)).astype(np.int8)
    sl = np.where(lo, close - EXIT_SL_ATR * atr, np.where(sh, close + EXIT_SL_ATR * atr, np.nan))
    tp = np.where(lo, close + EXIT_TP_ATR * atr, np.where(sh, close - EXIT_TP_ATR * atr, np.nan))
    if len(close) == 0:
        sl, tp = np.array([], dtype=float), np.array([], dtype=float)
    return SignalSet(entry=sig, sl=sl, tp=tp, time_stop_bars=EXIT_TIME_STOP_BARS)


def sweep_vol_signals(df: pd.DataFrame) -> SignalSet:
    """B1 SWEEP_VOL: sweep of the prior 20-bar low/high + reclaim + volume > 1.5x mean."""
    high, low, close, vol = _cols(df, ("high", "low", "close", "volume"))
    prior_low, prior_high = _prior_roll(low, 20, "min"), _prior_roll(high, 20, "max")
    vol_ok = vol > 1.5 * _prior_roll(vol, 20, "mean")
    long_ok = (low < prior_low) & (close > prior_low) & vol_ok
    short_ok = (high > prior_high) & (close < prior_high) & vol_ok
    return _bracket_signals(df, long_ok, short_ok, causal_atr(df))


def breakout_vol_signals(df: pd.DataFrame) -> SignalSet:
    """B2 BREAKOUT_VOL: close beyond the prior 20-bar range + volume > 1.5x mean."""
    high, low, close, vol = _cols(df, ("high", "low", "close", "volume"))
    prior_low, prior_high = _prior_roll(low, 20, "min"), _prior_roll(high, 20, "max")
    vol_ok = vol > 1.5 * _prior_roll(vol, 20, "mean")
    long_ok = (close > prior_high) & vol_ok
    short_ok = (close < prior_low) & vol_ok
    return _bracket_signals(df, long_ok, short_ok, causal_atr(df))


def ob_fvg_choch_vol_signals(df: pd.DataFrame) -> SignalSet:
    """B3 OB_FVG_CHOCH_VOL - exact mechanical definitions are in the module docstring."""
    high, low, close, open_, vol = _cols(df, ("high", "low", "close", "open", "volume"))
    atr = causal_atr(df)
    n = len(close)
    if n < 6:
        return _bracket_signals(df, np.zeros(n, dtype=bool), np.zeros(n, dtype=bool), atr)
    h_m1, h_m2, h_m3, h_m4 = (np.roll(high, k) for k in (1, 2, 3, 4))
    l_m1, l_m2, l_m3, l_m4 = (np.roll(low, k) for k in (1, 2, 3, 4))
    c_m2, o_m2 = np.roll(close, 2), np.roll(open_, 2)
    bull_fvg, bear_fvg = low > h_m2, high < l_m2
    swing_low = (l_m2 < l_m4) & (l_m2 < l_m3) & (l_m2 < l_m1) & (l_m2 < low)
    swing_high = (h_m2 > h_m4) & (h_m2 > h_m3) & (h_m2 > h_m1) & (h_m2 > high)
    recent_high, recent_low = _prior_roll(high, 10, "max"), _prior_roll(low, 10, "min")
    mean_vol = _prior_roll(vol, 20, "mean")
    vol_ok = np.isfinite(mean_vol) & (vol > mean_vol)
    warm = np.zeros(n, dtype=bool)
    warm[4:] = True  # np.roll wraps; the first 4 bars are never valid
    long_ok = bull_fvg & (c_m2 < o_m2) & (swing_low | (close > recent_high)) & vol_ok & warm
    short_ok = bear_fvg & (c_m2 > o_m2) & (swing_high | (close < recent_low)) & vol_ok & warm
    return _bracket_signals(df, long_ok, short_ok, atr)


def ema9_cross_vol_signals(df: pd.DataFrame) -> SignalSet:
    """B4 EMA9_CROSS_VOL: close crosses EMA9 + volume > prior 20-bar mean."""
    close, vol = _cols(df, ("close", "volume"))
    if len(close) == 0:
        return SignalSet(entry=np.zeros(0, dtype=np.int8), sl=np.zeros(0), tp=np.zeros(0))
    ema9 = causal_ema(df["close"], 9).to_numpy(dtype=float)
    mean_vol = _prior_roll(vol, 20, "mean")
    vol_ok = np.isfinite(mean_vol) & (vol > mean_vol)
    prev_ema, prev_close = np.roll(ema9, 1), np.roll(close, 1)
    valid = vol_ok & np.isfinite(ema9) & np.isfinite(prev_ema)
    valid[0] = False  # np.roll wraps; bar 0 is never valid
    long_ok = valid & (prev_close <= prev_ema) & (close > ema9)
    short_ok = valid & (prev_close >= prev_ema) & (close < ema9)
    return _bracket_signals(df, long_ok, short_ok, causal_atr(df))


def amt_full_2step_signals(df: pd.DataFrame, btc_filter: Optional[np.ndarray] = None) -> SignalSet:
    """A AMT_FULL_2STEP - the full AMT 2-step gate (definitions frozen in the module docstring).

    Step 1 (bar t-1) = location + anomaly:
        * location: close[t-1] < POC[t-1] (discount, long) / > POC[t-1] (premium, short)
        * anomaly:  exhaustion = low volume tier (<0.75x mean) and spread < 0.8 ATR14
                     absorption = high/extreme volume tier (>=1.5x mean), strong opposing delta
                     (|delta| >= 20% of volume) and small progress (body <= 50% of range)
    Step 2 (bar t) = confirming bar: volume > 20-bar mean, body >= 60% of range, delta sign
        matching the trade direction, close in the trade direction.
    Model 1 (VAL sweep & reclaim): low[t-1] < VAL[t-1] < close[t-1] < POC[t-1].
    Model 2 (POC retest, anti-chase): close[t-1] - VAL[t] > 1.5 ATR14 and close[t-1] >= POC[t-1];
        bar t sweeps the POC and closes above it (low[t] <= POC[t] < close[t]).
    SL = min(VAL[t], low[t-1]) - 0.2 ATR (model 1) / min(POC[t], low[t]) - 0.2 ATR (model 2);
    TP = VAH[t] (requires VAH[t] > close[t]). Mirror for shorts (VAL/VAH/POC swapped, sign flipped).
    The BTC filter blocks longs only: weak BTC leaves shorts valid (playbook section 6).
    """
    high, low, close, open_, vol = _cols(df, ("high", "low", "close", "open", "volume"))
    taker_buy = df["taker_buy_base"].to_numpy(dtype=float) if "taker_buy_base" in df.columns else np.full(len(close), np.nan)
    delta = 2.0 * taker_buy - vol
    n = len(close)
    atr = causal_atr(df)
    tier = _volume_tier(vol, mean_win=VA_LOOKBACK)
    mean_vol = _prior_roll(vol, 20, "mean")
    btc_ok = np.ones(n, dtype=bool) if btc_filter is None else np.asarray(btc_filter, dtype=bool)

    rng = high - low
    safe_rng = np.where(rng > 0.0, rng, 1.0)
    body_frac = np.where(rng > 0.0, np.abs(close - open_) / safe_rng, 0.0)
    bar_high_vol = np.isfinite(mean_vol) & (vol > mean_vol)
    step2_long = bar_high_vol & (body_frac >= 0.60) & (delta > 0.0) & (close > open_)
    step2_short = bar_high_vol & (body_frac >= 0.60) & (delta < 0.0) & (close < open_)
    cand = step2_long | step2_short

    needed = cand.copy()
    needed[:-1] |= cand[1:]  # bar t also reads the value area of bar t-1
    needed[:VA_LOOKBACK] = False  # the value area needs a full prior window
    va = rolling_value_area(high, low, close, vol, lookback=VA_LOOKBACK, vol_pct=VA_VOLUME_PCT, bins=VA_BINS, mask=needed)
    poc, vah, val = va["poc"], va["vah"], va["val"]

    sig = np.zeros(n, dtype=np.int8)
    sl = np.full(n, np.nan)
    tp = np.full(n, np.nan)
    for t in np.nonzero(cand)[0]:
        t = int(t)
        if t < VA_LOOKBACK + 1 or not np.isfinite(atr[t]) or atr[t] <= 0.0:
            continue
        if not np.all(np.isfinite([poc[t], vah[t], val[t], poc[t - 1], vah[t - 1], val[t - 1]])):
            continue
        if va_overlap_pct(val[t - 1], vah[t - 1], val[t], vah[t]) < VA_OVERLAP_MIN_PCT:
            continue

        prev_rng = high[t - 1] - low[t - 1]
        prev_body_frac = abs(close[t - 1] - open_[t - 1]) / prev_rng if prev_rng > 0.0 else 0.0
        exhaustion = tier[t - 1] == 0 and prev_rng < 0.8 * atr[t]
        d_prev = delta[t - 1]
        strong_delta = abs(d_prev) >= 0.2 * vol[t - 1]
        guard = 0.2 * atr[t]

        if btc_ok[t] and step2_long[t] and vah[t] > close[t]:
            absorption = tier[t - 1] >= 2 and d_prev < 0.0 and strong_delta and prev_body_frac <= 0.5
            if exhaustion or absorption:
                if close[t - 1] < poc[t - 1] and low[t - 1] < val[t - 1] < close[t - 1]:
                    stop = min(val[t], low[t - 1]) - guard
                    if stop < close[t]:
                        sig[t], sl[t], tp[t] = 1, stop, vah[t]
                        continue
                if (close[t - 1] - val[t]) > POC_RETEST_ATR * atr[t] and close[t - 1] >= poc[t - 1]:
                    if low[t] <= poc[t] < close[t]:
                        stop = min(poc[t], low[t]) - guard
                        if stop < close[t]:
                            sig[t], sl[t], tp[t] = 1, stop, vah[t]
                            continue

        if step2_short[t] and val[t] < close[t]:
            absorption = tier[t - 1] >= 2 and d_prev > 0.0 and strong_delta and prev_body_frac <= 0.5
            if exhaustion or absorption:
                if close[t - 1] > poc[t - 1] and high[t - 1] > vah[t - 1] > close[t - 1]:
                    stop = max(vah[t], high[t - 1]) + guard
                    if stop > close[t]:
                        sig[t], sl[t], tp[t] = -1, stop, val[t]
                        continue
                if (vah[t] - close[t - 1]) > POC_RETEST_ATR * atr[t] and close[t - 1] <= poc[t - 1]:
                    if high[t] >= poc[t] > close[t]:
                        stop = max(poc[t], high[t]) + guard
                        if stop > close[t]:
                            sig[t], sl[t], tp[t] = -1, stop, val[t]
                            continue

    return SignalSet(entry=sig, sl=sl, tp=tp, time_stop_bars=EXIT_TIME_STOP_BARS)


def build_btc_filter_series(btc_1h: pd.DataFrame, ema_period: int = BTC_EMA_PERIOD_1H) -> pd.Series:
    """BTC regime filter: True while BTC 1h close > its 1h EMA50 (i.e. not an aggressive selloff).

    Indexed by the 1h bar CLOSE timestamp so a 30m decision only sees 1h bars already closed.
    """
    if btc_1h is None or btc_1h.empty:
        return pd.Series(dtype="bool")
    ema50 = causal_ema(btc_1h["close"], ema_period)
    state = btc_1h["close"].to_numpy(dtype=float) > ema50.to_numpy(dtype=float)
    close_ts = pd.to_datetime(btc_1h["open_ts"], unit="ms", utc=True) + pd.Timedelta(hours=1)
    s = pd.Series(state, index=close_ts).loc[ema50.notna().to_numpy()]
    return s.loc[~s.index.duplicated(keep="last")].sort_index()


def _ns_index(index: Any) -> pd.DatetimeIndex:
    """DatetimeIndex normalised to nanosecond resolution (pandas >= 2.0 may use ms/us)."""
    idx = pd.DatetimeIndex(index)
    try:
        return idx.as_unit("ns")
    except Exception:  # pandas < 2.0 has no as_unit and is always ns already
        return idx


def align_btc_filter(btc_filter: Optional[pd.Series], df30: pd.DataFrame) -> Optional[np.ndarray]:
    """Align the time-indexed BTC filter onto a 30m coin frame (forward-fill, strictly causal)."""
    if btc_filter is None or len(btc_filter) == 0 or df30.empty:
        return None
    bar_close = _ns_index(pd.to_datetime(df30["open_ts"], unit="ms", utc=True) + pd.Timedelta(minutes=30))
    idx = _ns_index(btc_filter.index)
    s = pd.Series(np.asarray(btc_filter, dtype=bool), index=idx)
    aligned = s.reindex(idx.union(bar_close)).ffill().reindex(bar_close)
    return aligned.fillna(False).to_numpy(dtype=bool)


# ─── TRADE SIMULATION (NEXT-BAR OPEN ENTRY, STOP-FIRST FILLS) ──────────────
def reprice_trades(trades: pd.DataFrame, fee_bps_rt: float) -> pd.DataFrame:
    """Recompute fee/net columns of an already-simulated trade table for a new round-trip fee."""
    if trades.empty:
        return trades.copy()
    out = trades.copy()
    out["fee_ret"] = fee_bps_rt / 10000.0
    out["net_ret"] = out["gross_ret"] - out["fee_ret"] - out["funding_ret"]
    out["r_net"] = out["net_ret"] / out["risk_frac"]
    return out


def simulate_trades(
    df: pd.DataFrame, signals: SignalSet, funding: Optional[pd.DataFrame] = None,
    fee_bps_rt: float = BASE_FEE_BPS_RT, stats: Optional[Dict[str, Any]] = None,
) -> pd.DataFrame:
    """Simulate one coin's trades for one signal set (strictly causal, closed bars only).

    A signal on bar t enters at the OPEN of bar t+1. Inside the holding window the STOP is checked
    before the TARGET on every bar (stop-first when both are touched in the same bar). The exit is
    the first of stop, target or ``time_stop_bars`` bars (exit at that bar's close). A signal whose
    next-bar open already sits at/beyond the stop (stop gapped through) is skipped and counted in
    ``stats["skipped_gap_open"]``. Trades are non-overlapping per coin. Funding is charged for every
    settlement timestamp in [entry bar open, exit bar close) - a long pays positive funding, a short
    receives it.
    """
    ts = pd.to_datetime(df["open_ts"], unit="ms", utc=True)
    open_, high, low, close = _cols(df, ("open", "high", "low", "close"))
    n = len(df)
    entry_sig, sl_arr, tp_arr, time_stop = signals.entry, signals.sl, signals.tp, int(signals.time_stop_bars)
    has_fund = funding is not None and len(funding) > 0
    fund_ts = funding["ts_ms"].to_numpy(dtype=np.int64) if has_fund else np.empty(0, dtype=np.int64)
    fund_rate = funding["rate"].to_numpy(dtype=float) if has_fund else np.empty(0, dtype=float)
    if stats is not None:
        stats.setdefault("skipped_gap_open", 0)

    rows: List[Dict[str, Any]] = []
    t = 0
    while t < n - 1:
        direction = int(entry_sig[t])
        if direction == 0 or not np.isfinite(sl_arr[t]) or not np.isfinite(tp_arr[t]):
            t += 1
            continue
        entry_idx = t + 1
        entry_price, stop_price, tp_price = float(open_[entry_idx]), float(sl_arr[t]), float(tp_arr[t])
        if not np.isfinite(entry_price) or entry_price <= 0.0:
            t += 1
            continue
        if (direction > 0 and entry_price <= stop_price) or (direction < 0 and entry_price >= stop_price):
            if stats is not None:  # stop gapped through before we could be filled
                stats["skipped_gap_open"] = int(stats.get("skipped_gap_open", 0)) + 1
            t += 1
            continue
        risk_per_unit = abs(entry_price - stop_price)
        if risk_per_unit <= 1e-12 * max(entry_price, 1.0):
            t += 1
            continue

        exit_idx: Optional[int] = None
        exit_price = float("nan")
        reason = "TIME_STOP"
        if (direction > 0 and entry_price >= tp_price) or (direction < 0 and entry_price <= tp_price):
            exit_idx, exit_price, reason = entry_idx, tp_price, "TARGET"  # gapped past TP: fill AT tp
        else:
            for k in range(entry_idx, min(entry_idx + time_stop, n)):
                if direction > 0:
                    hit_sl, hit_tp = low[k] <= stop_price, high[k] >= tp_price
                else:
                    hit_sl, hit_tp = high[k] >= stop_price, low[k] <= tp_price
                if hit_sl:  # STOP FIRST
                    exit_idx, exit_price, reason = k, stop_price, "STOP"
                    break
                if hit_tp:
                    exit_idx, exit_price, reason = k, tp_price, "TARGET"
                    break
        if exit_idx is None:
            exit_idx = min(entry_idx + time_stop - 1, n - 1)
            exit_price = float(close[exit_idx])

        gross_ret = direction * (float(exit_price) - entry_price) / entry_price
        fund_paid = 0.0
        if has_fund:
            start_ms = int(ts.iloc[entry_idx].timestamp() * 1000)
            end_ms = int(ts.iloc[exit_idx].timestamp() * 1000) + BAR_MS  # exit bar close
            mask = (fund_ts >= start_ms) & (fund_ts < end_ms)
            if mask.any():
                fund_paid = direction * float(fund_rate[mask].sum())
        risk_frac = risk_per_unit / entry_price
        rows.append(
            {
                "entry_ts": ts.iloc[entry_idx], "exit_ts": ts.iloc[exit_idx], "direction": direction,
                "entry": entry_price, "stop": stop_price, "target": tp_price, "exit": float(exit_price),
                "exit_reason": reason, "bars_held": int(exit_idx - entry_idx + 1), "risk_frac": risk_frac,
                "gross_ret": gross_ret, "funding_ret": fund_paid, "r_gross": gross_ret / risk_frac,
                "year": int(ts.iloc[entry_idx].year),
            }
        )
        t = exit_idx + 1  # non-overlapping per coin

    return reprice_trades(pd.DataFrame(rows), fee_bps_rt)


# ─── METRICS ────────────────────────────────────────────────────────────────
def daily_equity_from_trades(trades: pd.DataFrame, risk_per_trade: float = RISK_PER_TRADE) -> pd.Series:
    """Daily equity compounding fixed 1% risk per trade (per-trade multiplier ``1 + 0.01 * R_net``).

    Profit is booked on the UTC day a trade closes. Every calendar day between the first and the
    last is present (flat days = 0.0 return), so the series used for Sharpe and the Deflated Sharpe
    Ratio is a genuine daily series.
    """
    if trades.empty:
        return pd.Series(dtype=float)
    per_day = trades.groupby(trades["exit_ts"].dt.floor("D"))["r_net"].apply(
        lambda s: float(np.prod(1.0 + risk_per_trade * s.to_numpy(dtype=float)) - 1.0)
    )
    per_day.index = _ns_index(per_day.index)
    start, end = per_day.index.min().tz_convert("UTC"), per_day.index.max().tz_convert("UTC")
    full_idx = _ns_index(pd.date_range(start, end, freq="D"))
    return (1.0 + per_day.reindex(full_idx).fillna(0.0)).cumprod()


def daily_returns_from_trades(trades: pd.DataFrame, risk_per_trade: float = RISK_PER_TRADE) -> pd.Series:
    """Daily return series of the equal-risk equity curve (see `daily_equity_from_trades`)."""
    eq = daily_equity_from_trades(trades, risk_per_trade)
    if eq.empty:
        return pd.Series(dtype=float)
    return eq.pct_change(fill_method=None).fillna(eq.iloc[0] - 1.0)


def _empty_metrics() -> Dict[str, Any]:
    return {
        "trades": 0, "win_rate": 0.0, "win_rate_gross": 0.0, "mean_r_net": 0.0, "mean_r_gross": 0.0, "gross_t_stat": 0.0,
        "mean_net_ret": 0.0, "mean_gross_ret": 0.0, "total_return_1pct": 0.0, "sharpe": 0.0,
        "max_dd": 0.0, "yearly_mean_r_net": {y: 0.0 for y in YEAR_LABELS},
        "yearly_trades": {y: 0 for y in YEAR_LABELS}, "positive_years": 0, "sign_stability": 0.0,
        "yearly_sign_flips": 0, "funding_total": 0.0,
    }


def day_clustered_t(values: pd.Series, entry_ts: pd.Series) -> float:
    """t-stat of the mean with errors clustered by UTC entry day.

    Eight coins that signal on the same day are close to one bet; treating every trade as
    independent would overstate the evidence.
    """
    n = len(values)
    day_sums = (values - values.mean()).groupby(entry_ts.dt.floor("D")).sum()
    g = len(day_sums)
    if g < 2:
        return 0.0
    se = math.sqrt(g / (g - 1) * float((day_sums**2).sum())) / n
    return float(values.mean()) / se if se > 0.0 else 0.0


def compute_metrics(trades: pd.DataFrame) -> Dict[str, Any]:
    """Full metric block for one strategy x fee scenario."""
    if len(trades) == 0:
        return _empty_metrics()
    eq = daily_equity_from_trades(trades)
    daily_ret = eq.pct_change(fill_method=None).fillna(eq.iloc[0] - 1.0)
    sharpe = float(daily_ret.mean() / daily_ret.std() * math.sqrt(365.0)) if float(daily_ret.std()) > 0.0 else 0.0
    yearly = {
        y: (round(float(trades.loc[trades["year"] == int(y), "r_net"].mean()), 4) if int((trades["year"] == int(y)).sum()) else 0.0)
        for y in YEAR_LABELS
    }
    vals = list(yearly.values())
    r_gross = trades["r_gross"]
    flips = int(sum(1 for i in range(1, len(vals)) if (vals[i] > 0.0) != (vals[i - 1] > 0.0)))
    return {
        "trades": int(len(trades)),
        "win_rate": round(float((trades["net_ret"] > 0.0).mean()), 4),
        "win_rate_gross": round(float((trades["gross_ret"] > 0.0).mean()), 4),
        "mean_r_net": round(float(trades["r_net"].mean()), 4),
        "mean_r_gross": round(float(r_gross.mean()), 4),
        "gross_t_stat": round(day_clustered_t(r_gross, trades["entry_ts"]), 2),
        "mean_net_ret": round(float(trades["net_ret"].mean()), 6),
        "mean_gross_ret": round(float(trades["gross_ret"].mean()), 6),
        "total_return_1pct": round(float(eq.iloc[-1] - 1.0), 4),
        "sharpe": round(sharpe, 3),
        "max_dd": round(float((eq / eq.cummax() - 1.0).min()), 4),
        "yearly_mean_r_net": yearly,
        "yearly_trades": {y: int((trades["year"] == int(y)).sum()) for y in YEAR_LABELS},
        "positive_years": int(sum(1 for v in vals if v > 0.0)),
        "sign_stability": round(sum(1 for v in vals if v > 0.0) / len(vals), 4),
        "yearly_sign_flips": flips,
        "funding_total": round(float(trades["funding_ret"].sum()), 6),
    }


def classify_strategy(metrics: Dict[str, Any]) -> str:
    """'edge' (net > 0), 'execution_context' (a gross edge that costs eat), 'trap' (a repeatable
    gross loss) or 'no_edge' (gross result inside the noise, day-clustered |t| < 2)."""
    if float(metrics.get("mean_r_net", 0.0)) > 0.0:
        return "edge"
    t = float(metrics.get("gross_t_stat", 0.0))
    return "no_edge" if abs(t) < 2.0 else ("execution_context" if t > 0.0 else "trap")


def evaluate_verdict(metrics_30: Dict[str, Any], dsr_prob: float) -> Tuple[str, List[str]]:
    """PASS iff mean net R > 0 at 30 bps AND >= 4 of 5 years positive AND DSR prob >= 0.95."""
    failed: List[str] = []
    if not (float(metrics_30.get("mean_r_net", 0.0)) > 0.0):
        failed.append("mean_net_r_30bps<=0")
    if int(metrics_30.get("positive_years", 0)) < 4:
        failed.append("positive_years<4")
    if not (float(dsr_prob) >= 0.95):
        failed.append("dsr_prob<0.95")
    return ("PASS" if not failed else "REJECTED"), failed


# ─── STRATEGY REGISTRY + RUNNER ────────────────────────────────────────────
def build_signals(
    strategy_id: str, df30: pd.DataFrame, btc_filter: Optional[Union[np.ndarray, pd.Series]] = None
) -> SignalSet:
    """Pure dispatch: build the signed entry signals for one strategy on one coin."""
    if isinstance(btc_filter, pd.Series):
        btc_filter = align_btc_filter(btc_filter, df30)
    dispatch = {
        "AMT_FULL_2STEP": lambda: amt_full_2step_signals(df30, btc_filter=btc_filter),
        "SWEEP_VOL": lambda: sweep_vol_signals(df30),
        "BREAKOUT_VOL": lambda: breakout_vol_signals(df30),
        "OB_FVG_CHOCH_VOL": lambda: ob_fvg_choch_vol_signals(df30),
        "EMA9_CROSS_VOL": lambda: ema9_cross_vol_signals(df30),
    }
    if strategy_id not in dispatch:
        raise ValueError(f"unknown strategy id: {strategy_id}")
    return dispatch[strategy_id]()


def run_all_strategies(
    coin_frames: Dict[str, pd.DataFrame], funding_frames: Dict[str, pd.DataFrame],
    btc_filter: Optional[pd.Series] = None, coins: Sequence[str] = COINS,
) -> Tuple[Dict[str, Any], Dict[str, Dict[str, pd.Series]], Dict[str, Any]]:
    """Run every strategy on every coin at 14 and 30 bps round-trip.

    Signals are computed once per (strategy, coin) and simulated once; the two fee scenarios are
    applied by repricing, so the signal pass is never repeated. Returns
    ``(results, daily_returns_by_strategy_and_fee, sim_stats)``.
    """
    active_coins = [c for c in coins if c in coin_frames and not coin_frames[c].empty]
    funding_missing = {
        c: "no usable funding rows"
        for c in active_coins
        if funding_frames.get(c) is None or len(funding_frames.get(c, [])) == 0
    }
    results: Dict[str, Any] = {}
    daily_returns: Dict[str, Dict[str, pd.Series]] = {}
    sim_stats: Dict[str, Any] = {
        "skipped_gap_open": 0, "signals_total": 0, "trades_simulated": 0, "signals_by_strategy": {},
    }
    for sid in STRATEGY_IDS:
        trades_by_fee: Dict[float, List[pd.DataFrame]] = {fee: [] for fee in FEE_SCENARIOS}
        for c in active_coins:
            df = coin_frames[c]
            bf = align_btc_filter(btc_filter, df) if sid == "AMT_FULL_2STEP" else None
            sig = build_signals(sid, df, btc_filter=bf)
            n_sig = int((sig.entry != 0).sum())
            sim_stats["signals_total"] += n_sig
            sim_stats["signals_by_strategy"][sid] = int(sim_stats["signals_by_strategy"].get(sid, 0)) + n_sig
            base = simulate_trades(df, sig, funding=funding_frames.get(c), fee_bps_rt=0.0, stats=sim_stats)
            sim_stats["trades_simulated"] += int(len(base))
            for fee in FEE_SCENARIOS:
                tr = reprice_trades(base, fee)
                if not tr.empty:
                    tr["coin"] = c
                    trades_by_fee[fee].append(tr)
        per_fee: Dict[str, Any] = {}
        daily_returns[sid] = {}
        for fee in FEE_SCENARIOS:
            all_tr = pd.concat(trades_by_fee[fee], ignore_index=True) if trades_by_fee[fee] else pd.DataFrame()
            per_fee[f"{int(fee)}bps"] = compute_metrics(all_tr)
            daily_returns[sid][f"{int(fee)}bps"] = daily_returns_from_trades(all_tr)
        results[sid] = per_fee
    results["_meta"] = {
        "coins": active_coins,
        "funding_missing_coins": funding_missing,
        "funding_missing_flag": bool(funding_missing),
    }
    return results, daily_returns, sim_stats


# ─── LEDGER + SUMMARY ──────────────────────────────────────────────────────
# What changed after results had been seen. Recorded with every entry, so a reader can discount it.
POST_RESULT_CHANGES = (
    "Changed after a first unrecorded run on the same 2020-2024 window: the OB_FVG_CHOCH_VOL order-block "
    "bar (now t-2), the classification labels (noise band |t| < 2, day-clustered t) and booking profit on "
    "the exit day. The pass rule never changed and every strategy was REJECTED before and after."
)


def next_amt_ledger_ids(ledger: List[Dict[str, Any]], count: int) -> List[str]:
    """Continue ``H-AMT-<n>`` numbering after the max numeric H-id in the ledger."""
    max_h = 0
    for row in ledger:
        rid = str(row.get("id", ""))
        if rid.startswith("H-"):
            for part in rid[2:].split("-"):
                if part.isdigit():
                    max_h = max(max_h, int(part))
    return [f"H-AMT-{max_h + 1 + i}" for i in range(count)]


def build_ledger_entries(summary: Dict[str, Any], ledger: List[Dict[str, Any]], run_date: str) -> List[Dict[str, Any]]:
    """One ledger entry per strategy: PASS -> CANDIDATE_CLOCK_A_PASS else REJECTED_DEAD_END."""
    ids = next_amt_ledger_ids(ledger, len(STRATEGY_IDS))
    base_trials = int(cumulative_trials(ledger)["total_all_time"])
    entries: List[Dict[str, Any]] = []
    for i, sid in enumerate(STRATEGY_IDS):
        res = summary.get("strategies", {}).get(sid, {})
        m14, m30 = res.get("14bps", {}), res.get("30bps", {})
        dsr30 = summary.get("dsr", {}).get(sid, {}).get("30bps", {})
        vd = summary.get("verdict", {}).get(sid, {})
        entries.append(
            {
                "id": ids[i], "date": run_date, "family": FAMILY, "name": sid, "trials_consumed": 1,
                "status": "CANDIDATE_CLOCK_A_PASS" if vd.get("verdict") == "PASS" else "REJECTED_DEAD_END",
                "summary": (
                    f"{sid}: {m30.get('trades', 0)} trades 2020-2024, mean net R@30bps {m30.get('mean_r_net', 0.0)} "
                    f"(gross {m30.get('mean_r_gross', 0.0)}, t={m30.get('gross_t_stat', 0.0)}), WR {m30.get('win_rate', 0.0)}, "
                    f"1% risk equity {m30.get('total_return_1pct', 0.0)}, Sharpe {m30.get('sharpe', 0.0)}, "
                    f"maxDD {m30.get('max_dd', 0.0)}, DSR prob {dsr30.get('dsr_prob', 0.0)} "
                    f"(trials {dsr30.get('n_trials', 0)}), class {vd.get('classification', 'no_edge')}, "
                    f"failed: {vd.get('failed_conditions', [])}"
                ),
                "trials_total_before": base_trials,
                "trials_total_after": base_trials + len(STRATEGY_IDS),
                "mean_r_net_14bps": m14.get("mean_r_net", 0.0),
                "mean_r_net_30bps": m30.get("mean_r_net", 0.0),
                "mean_r_gross_30bps": m30.get("mean_r_gross", 0.0),
                "trades_30bps": m30.get("trades", 0),
                "win_rate_30bps": m30.get("win_rate", 0.0),
                "total_return_30bps": m30.get("total_return_1pct", 0.0),
                "sharpe_30bps": m30.get("sharpe", 0.0),
                "max_dd_30bps": m30.get("max_dd", 0.0),
                "dsr_prob": dsr30.get("dsr_prob", 0.0),
                "verdict": vd.get("verdict"),
                "failed_conditions": vd.get("failed_conditions", []),
                "classification": vd.get("classification"),
                "post_result_changes": POST_RESULT_CHANGES,
            }
        )
    return entries


# ─── CROSSOVER (SECTION C) — HONEST NOT_RUN STUB ───────────────────────────
def run_crossover_test() -> Dict[str, Any]:
    """Does a 7d/14d taker-delta pillar or coin-vs-BTC RS filter improve K2-CSMF-v2 daily?

    NOT_RUN: K2-CSMF-v2 is a daily cross-sectional engine whose frozen inputs live in
    ``DATA_DIR/external/binance_perp_daily_2020_2024.parquet`` (see ``quant/quant_alpha_engine.py``)
    and require its 30-coin point-in-time universe (``TOP_N = 30``). This run only has the 8-coin
    blue-chip intraday canonical perp set, so an 8-coin daily variant would be a different engine
    and would not answer the question honestly. Nothing here is faked.
    """
    return {
        "status": "NOT_RUN",
        "question": "Does a 7d/14d taker-delta pillar or coin-vs-BTC RS filter improve K2-CSMF-v2 daily?",
        "reason": (
            "K2-CSMF-v2 daily crossover needs the Top-30 daily perp panel; this run has only the "
            "8-coin intraday canonical perp set, so the crossover cannot be evaluated rigorously."
        ),
    }


# ─── ORCHESTRATION ─────────────────────────────────────────────────────────
def load_coin_frames(
    data_dir: Path, coins: Sequence[str] = COINS, seal_ms: int = SEAL_TS_MS
) -> Tuple[Dict[str, pd.DataFrame], Dict[str, pd.DataFrame], Dict[str, str], pd.DataFrame, Dict[str, str]]:
    """Load, seal, resample 30m and load funding for every coin.

    Returns ``(frames_30m, funding_frames, funding_missing_reasons, btc_1h, missing_files)``.
    """
    frames: Dict[str, pd.DataFrame] = {}
    funding: Dict[str, pd.DataFrame] = {}
    missing: Dict[str, str] = {}
    missing_files: Dict[str, str] = {}
    btc_1h = pd.DataFrame()
    start_ms = int(pd.Timestamp(DISCOVERY_START, tz="UTC").timestamp() * 1000)
    for c in coins:
        p15 = data_dir / "canonical" / c / "perp" / "15m.parquet"
        if not p15.exists():
            missing_files[c] = f"missing 15m parquet: {p15}"
            continue
        df30 = resample_15m_to_30m(load_ohlcv_parquet(p15, seal_ms=seal_ms))
        df30 = df30.loc[df30["open_ts"] >= start_ms].reset_index(drop=True)
        assert_sealed(df30, seal_ms=seal_ms)
        frames[c] = df30
        fdf, reason = load_funding_parquet(data_dir / "canonical" / c / "derivatives" / "funding.parquet", seal_ms=seal_ms)
        funding[c] = fdf
        if reason is not None:
            missing[c] = reason
        if c == "BTC":
            p1h = data_dir / "canonical" / c / "perp" / "1h.parquet"
            if p1h.exists():
                btc_1h = load_ohlcv_parquet(p1h, seal_ms=seal_ms, require_taker=False)
    return frames, funding, missing, btc_1h, missing_files


def run_backtest(
    data_dir: Path = DATA_DIR, coins: Sequence[str] = COINS, ledger_path: Path = LEDGER_PATH,
    record: bool = True, out_path: Optional[Path] = DEFAULT_OUT,
) -> Dict[str, Any]:
    """End-to-end Clock A run: load, evaluate, DSR, verdict, ledger record and JSON summary."""
    frames, funding, missing, btc_1h, missing_files = load_coin_frames(data_dir, coins=coins)
    if not frames:
        raise FileNotFoundError(f"no canonical 15m parquet found under {data_dir}")
    active_coins = [c for c in coins if c in frames]
    for c, reason in missing.items():
        print(f"[amt_backtest] funding missing for {c} ({reason}); charging 0.0 and flagging output", file=sys.stderr)

    btc_filter = build_btc_filter_series(btc_1h) if not btc_1h.empty else None
    if record and btc_filter is None:
        raise ValueError("BTC 1h data is missing, so the BTC filter cannot run; include BTC in --coins or use --no-record")
    results, daily_returns, sim_stats = run_all_strategies(frames, funding, btc_filter=btc_filter, coins=active_coins)

    ledger = load_ledger(ledger_path)
    prior_trials = int(cumulative_trials(ledger)["total_all_time"])
    n_trials = max(1, prior_trials + len(STRATEGY_IDS))

    dsr_out: Dict[str, Any] = {}
    verdict_out: Dict[str, Any] = {}
    for sid in STRATEGY_IDS:
        dsr14 = compute_deflated_sharpe_ratio(daily_returns[sid].get("14bps", pd.Series(dtype=float)), n_trials=n_trials)
        dsr30 = compute_deflated_sharpe_ratio(daily_returns[sid].get("30bps", pd.Series(dtype=float)), n_trials=n_trials)
        dsr_out[sid] = {"14bps": dsr14, "30bps": dsr30}
        verdict, failed = evaluate_verdict(results[sid]["30bps"], dsr30.get("dsr_prob", 0.0))
        verdict_out[sid] = {
            "verdict": verdict,
            "failed_conditions": failed,
            "classification": classify_strategy(results[sid]["30bps"]),
            "pass_rule": "mean_net_r_30bps>0 AND positive_years>=4 AND dsr_prob>=0.95",
        }

    out_doc: Dict[str, Any] = {
        "window": f"{DISCOVERY_START}..{DISCOVERY_END}",
        "fee_scenarios_bps_rt": list(FEE_SCENARIOS),
        "coins": active_coins,
        "coins_missing_files": missing_files,
        "funding_missing_coins": missing,
        "funding_missing_flag": bool(missing),
        "risk_per_trade": RISK_PER_TRADE,
        "strategies": {sid: results[sid] for sid in STRATEGY_IDS},
        "meta": results["_meta"],
        "btc_filter_available": btc_filter is not None,
        "sim_stats": sim_stats,
        "dsr": dsr_out,
        "verdict": verdict_out,
        "crossover": run_crossover_test(),
        "prior_trials": prior_trials,
        "n_trials_used": n_trials,
    }

    if record:
        run_date = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        for entry in build_ledger_entries(out_doc, ledger, run_date):
            append_ledger(entry, ledger_path)

    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(out_doc, indent=2, default=str), encoding="utf-8")
    return out_doc


# ─── CLI ────────────────────────────────────────────────────────────────────
def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Clock A AMT playbook backtest (2020-2024 only)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    run_p = sub.add_parser("run", help="Run the AMT Clock A backtest")
    run_p.add_argument("--coins", type=str, default=",".join(COINS), help="comma-separated coin list")
    run_p.add_argument("--no-record", action="store_true", help="do not append to research_ledger.jsonl")
    run_p.add_argument("--out", type=Path, default=DEFAULT_OUT, help="JSON summary output path")
    run_p.add_argument("--ledger", type=Path, default=LEDGER_PATH, help="ledger path")
    run_p.add_argument("--data-dir", type=Path, default=DATA_DIR, help="canonical data root")
    args = ap.parse_args(argv)
    if args.cmd != "run":
        return 1
    coins = [c.strip().upper() for c in args.coins.split(",") if c.strip()]
    doc = run_backtest(
        data_dir=args.data_dir, coins=coins, ledger_path=args.ledger,
        record=not args.no_record, out_path=args.out,
    )
    print(json.dumps(doc, indent=2, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
