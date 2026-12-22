"""Unit tests for the Clock A AMT playbook backtest (`quant/amt_backtest.py`).

Synthetic data only: no real disk data, no network, fast. Covers:
  1. causality: signals for bars <= t are identical (1e-12) when future bars are appended
  2. the hard 2025 seal: a 2025 row never reaches strategy code
  3. stop-first fills when SL and TP are hit in the same bar
  4. fee math: 14 vs 30 bps differs by exactly 16 bps per round trip
  5. value-area / POC correctness on a hand-built profile
  6. ledger append with --no-record writes nothing (tmp_path)
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Dict

import numpy as np
import pandas as pd
import pytest

from quant import amt_backtest as ab
from quant.rsi_verifier import load_ledger


# =============================================================================
# SYNTHETIC DATA HELPERS
# =============================================================================


def make_15m_frame(
    n_bars: int = 400,
    start: str = "2024-01-01",
    seed: int = 7,
    base_price: float = 100.0,
) -> pd.DataFrame:
    """Synthetic 15m OHLCV with taker_buy_base, left-labelled `open_ts` in ms."""
    rng = np.random.default_rng(seed)
    start_ts = int(pd.Timestamp(start, tz="UTC").timestamp() * 1000)
    open_ts = start_ts + np.arange(n_bars, dtype=np.int64) * 900_000
    rets = rng.normal(0.0, 0.002, size=n_bars)
    close = base_price * np.exp(np.cumsum(rets))
    open_ = np.concatenate(([base_price], close[:-1]))
    high = np.maximum(open_, close) * (1.0 + rng.uniform(0.0, 0.002, size=n_bars))
    low = np.minimum(open_, close) * (1.0 - rng.uniform(0.0, 0.002, size=n_bars))
    volume = rng.uniform(10.0, 100.0, size=n_bars)
    taker_buy = volume * rng.uniform(0.3, 0.7, size=n_bars)
    return pd.DataFrame(
        {
            "open_ts": open_ts,
            "open": open_,
            "high": high,
            "low": low,
            "close": close,
            "volume": volume,
            "taker_buy_base": taker_buy,
        }
    )


def make_30m_frame(n_bars: int = 800, start: str = "2024-01-01", seed: int = 11) -> pd.DataFrame:
    """Synthetic 30m frame (already aggregated) with taker_buy_base + delta."""
    rng = np.random.default_rng(seed)
    start_ts = int(pd.Timestamp(start, tz="UTC").timestamp() * 1000)
    open_ts = start_ts + np.arange(n_bars, dtype=np.int64) * ab.BAR_MS
    rets = rng.normal(0.0, 0.004, size=n_bars)
    close = 100.0 * np.exp(np.cumsum(rets))
    open_ = np.concatenate(([100.0], close[:-1]))
    high = np.maximum(open_, close) * (1.0 + rng.uniform(0.0, 0.004, size=n_bars))
    low = np.minimum(open_, close) * (1.0 - rng.uniform(0.0, 0.004, size=n_bars))
    volume = rng.uniform(10.0, 100.0, size=n_bars)
    taker_buy = volume * rng.uniform(0.3, 0.7, size=n_bars)
    df = pd.DataFrame(
        {
            "open_ts": open_ts,
            "open": open_,
            "high": high,
            "low": low,
            "close": close,
            "volume": volume,
            "taker_buy_base": taker_buy,
        }
    )
    df["delta"] = 2.0 * df["taker_buy_base"] - df["volume"]
    return df


def make_funding_frame(n: int = 500, start: str = "2024-01-01", rate: float = 0.0001) -> pd.DataFrame:
    start_ts = int(pd.Timestamp(start, tz="UTC").timestamp() * 1000)
    ts = start_ts + np.arange(n, dtype=np.int64) * 8 * 3_600_000
    return pd.DataFrame({"ts_ms": ts, "rate": np.full(n, rate, dtype=float)})


def _btc_filter_series(n_bars: int, start: str = "2024-01-01", value: bool = True) -> pd.Series:
    start_ts = int(pd.Timestamp(start, tz="UTC").timestamp() * 1000)
    ts = pd.to_datetime(start_ts + np.arange(n_bars, dtype=np.int64) * ab.BAR_MS, unit="ms", utc=True)
    return pd.Series(np.full(n_bars, value, dtype=bool), index=ts + pd.Timedelta(minutes=30))


def write_synthetic_canonical(root: Path, coins: tuple = ("BTC", "ETH"), n_15m: int = 800) -> None:
    """Write a tiny sealed canonical tree (15m + 1h + funding) for end-to-end tests."""
    for i, coin in enumerate(coins):
        perp = root / "canonical" / coin / "perp"
        deriv = root / "canonical" / coin / "derivatives"
        perp.mkdir(parents=True, exist_ok=True)
        deriv.mkdir(parents=True, exist_ok=True)
        df15 = make_15m_frame(n_bars=n_15m, start="2024-06-01", seed=100 + i)
        df15.to_parquet(perp / "15m.parquet", index=False)
        df1h = make_15m_frame(n_bars=n_15m // 4, start="2024-06-01", seed=200 + i)
        df1h["open_ts"] = df1h["open_ts"].iloc[0] + np.arange(len(df1h), dtype=np.int64) * 3_600_000
        df1h.to_parquet(perp / "1h.parquet", index=False)
        make_funding_frame(n=200, start="2024-06-01", rate=0.0001).to_parquet(
            deriv / "funding.parquet", index=False
        )


# =============================================================================
# 1. CAUSALITY: FUTURE BARS APPENDED DO NOT CHANGE PAST SIGNALS (1e-12)
# =============================================================================


def make_busy_30m_frame(n_bars: int = 6000, seed: int = 5) -> pd.DataFrame:
    """Gappy, fat-tailed 30m bars, so that EVERY strategy fires (see the signal floor below)."""
    rng = np.random.default_rng(seed)
    start_ts = int(pd.Timestamp("2024-01-01", tz="UTC").timestamp() * 1000)
    close = 100.0 + np.cumsum(rng.normal(0.0, 0.3, n_bars))
    close = 100.0 + (close - 100.0) * 0.2 + rng.normal(0.0, 0.5, n_bars)  # range-bound: stable value area
    open_ = close + rng.normal(0.0, 0.5, n_bars)
    high = np.maximum(open_, close) + rng.exponential(0.25, n_bars)
    low = np.minimum(open_, close) - rng.exponential(0.25, n_bars)
    volume = rng.lognormal(3.0, 0.9, n_bars)
    taker_buy = volume * rng.uniform(0.1, 0.9, n_bars)
    df = pd.DataFrame(
        {
            "open_ts": start_ts + np.arange(n_bars, dtype=np.int64) * ab.BAR_MS,
            "open": open_, "high": high, "low": low, "close": close,
            "volume": volume, "taker_buy_base": taker_buy,
        }
    )
    df["delta"] = 2.0 * df["taker_buy_base"] - df["volume"]
    return df


@pytest.mark.parametrize("strategy_id", list(ab.STRATEGY_IDS))
def test_signals_are_causal_when_future_bars_appended(strategy_id: str) -> None:
    """Signals for bars <= t must be identical (1e-12) after appending future bars."""
    df_full = make_busy_30m_frame()
    cut = 5000
    df_prefix = df_full.iloc[:cut].reset_index(drop=True)

    sig_prefix = ab.build_signals(strategy_id, df_prefix, btc_filter=_btc_filter_series(cut))
    sig_full = ab.build_signals(strategy_id, df_full, btc_filter=_btc_filter_series(len(df_full)))

    # A causality check on a strategy that never fires proves nothing.
    assert int((sig_prefix.entry != 0).sum()) >= 5, f"{strategy_id} barely fires: causality is untested"
    assert np.array_equal(sig_prefix.entry, sig_full.entry[:cut]), f"{strategy_id} entry changed"
    for name in ("sl", "tp"):
        a = np.asarray(getattr(sig_prefix, name))[:cut]
        b = np.asarray(getattr(sig_full, name))[:cut]
        assert np.array_equal(np.isfinite(a), np.isfinite(b)), f"{strategy_id}.{name} nan mask changed"
        finite = np.isfinite(a)
        assert float(np.max(np.abs(a[finite] - b[finite]))) <= ab.CAUSALITY_TOL


def _amt_sweep_frame(short: bool = False) -> pd.DataFrame:
    """60 balanced bars (POC ~100), an absorbed VAL sweep, then an aggressive up bar; or its mirror."""
    close = 100.0 + np.random.default_rng(3).normal(0.0, 0.4, 60)
    open_ = close - 0.05
    high, low = close + 0.2, close - 0.2
    volume, taker = np.full(60, 100.0), np.full(60, 50.0)
    va = ab.rolling_value_area(np.r_[high, 0], np.r_[low, 0], np.r_[close, 0], np.r_[volume, 0])
    val, poc = float(va["val"][60]), float(va["poc"][60])
    mid = 0.5 * (val + poc)
    bars = [(mid - 0.02, mid, mid + 0.02, 97.5, 400.0, 100.0),  # VAL sweep + reclaim, sellers absorbed
            (mid, poc + 0.1, poc + 0.12, mid - 0.02, 300.0, 240.0)]  # aggressive buyers
    o, c, h, l, v, b = (np.array(x) for x in zip(*bars))
    open_, close = np.r_[open_, o], np.r_[close, c]
    high, low = np.r_[high, h], np.r_[low, l]
    volume, taker = np.r_[volume, v], np.r_[taker, b]
    if short:
        open_, close, high, low = 200.0 - open_, 200.0 - close, 200.0 - low, 200.0 - high
        taker = volume - taker
    start_ts = int(pd.Timestamp("2024-01-01", tz="UTC").timestamp() * 1000)
    return pd.DataFrame(
        {
            "open_ts": start_ts + np.arange(len(close), dtype=np.int64) * ab.BAR_MS,
            "open": open_, "high": high, "low": low, "close": close,
            "volume": volume, "taker_buy_base": taker,
        }
    )


@pytest.mark.parametrize("short", [False, True])
def test_amt_sweep_fires_with_the_stop_beyond_the_sweep(short: bool) -> None:
    df = _amt_sweep_frame(short)
    sig = ab.amt_full_2step_signals(df)
    want = -1 if short else 1
    assert list(np.nonzero(sig.entry)[0]) == [len(df) - 1] and sig.entry[-1] == want
    if short:
        assert sig.sl[-1] > df["high"].iloc[-2] and sig.tp[-1] < df["close"].iloc[-1]
    else:
        assert sig.sl[-1] < df["low"].iloc[-2] and sig.tp[-1] > df["close"].iloc[-1]


def test_weak_btc_blocks_amt_longs_but_not_shorts() -> None:
    """Playbook section 6: a BTC selloff blocks alt longs; shorts stay a valid read."""
    weak = np.zeros(62, dtype=bool)
    assert ab.amt_full_2step_signals(_amt_sweep_frame(False), btc_filter=weak).entry[-1] == 0
    assert ab.amt_full_2step_signals(_amt_sweep_frame(True), btc_filter=weak).entry[-1] == -1


def test_trades_are_causal_when_future_bars_appended() -> None:
    """Simulated trades that closed before the cutoff must be identical after appending future bars."""
    df = make_busy_30m_frame()
    cut = 5000
    df_prefix = df.iloc[:cut].reset_index(drop=True)
    fund = make_funding_frame()
    assert int(fund["ts_ms"].max()) > int(df["open_ts"].iloc[-1]), "funding must cover the whole frame"
    cut_ts = pd.to_datetime(int(df_prefix["open_ts"].iloc[-1]), unit="ms", utc=True)
    for sid in ab.STRATEGY_IDS:
        tr_prefix = ab.simulate_trades(
            df_prefix, ab.build_signals(sid, df_prefix), funding=fund, fee_bps_rt=30.0
        )
        tr_full = ab.simulate_trades(df, ab.build_signals(sid, df), funding=fund, fee_bps_rt=30.0)
        # Only compare trades that fully closed BEFORE the cutoff (a trade still open at the cutoff is
        # legitimately truncated in the prefix run by construction)
        a = tr_prefix.loc[tr_prefix["exit_ts"] < cut_ts] if len(tr_prefix) else tr_prefix
        b = tr_full.loc[tr_full["exit_ts"] < cut_ts] if len(tr_full) else tr_full
        assert len(a) == len(b), f"{sid}: trade count before the cutoff changed"
        assert len(a) >= 5, f"{sid} barely trades: causality is untested"
        assert np.allclose(a["entry"].to_numpy(dtype=float), b["entry"].to_numpy(dtype=float), atol=0.0, rtol=0.0)
        assert np.allclose(a["exit"].to_numpy(dtype=float), b["exit"].to_numpy(dtype=float), atol=0.0, rtol=0.0)
        assert np.allclose(a["net_ret"].to_numpy(dtype=float), b["net_ret"].to_numpy(dtype=float), atol=1e-12, rtol=0.0)


def test_value_area_is_causal_prior_window_only() -> None:
    """Appending future bars must not change the value area computed at earlier bars."""
    df = make_30m_frame(n_bars=400, seed=5)
    high, low = df["high"].to_numpy(dtype=float), df["low"].to_numpy(dtype=float)
    close, vol = df["close"].to_numpy(dtype=float), df["volume"].to_numpy(dtype=float)
    va_full = ab.rolling_value_area(high, low, close, vol, lookback=48)
    cut = 300
    va_cut = ab.rolling_value_area(high[:cut], low[:cut], close[:cut], vol[:cut], lookback=48)
    for key in ("poc", "vah", "val"):
        a, b = va_cut[key], va_full[key][:cut]
        assert np.array_equal(np.isfinite(a), np.isfinite(b))
        finite = np.isfinite(a)
        assert float(np.max(np.abs(a[finite] - b[finite]))) <= ab.CAUSALITY_TOL


# =============================================================================
# 2. HARD 2025 SEAL
# =============================================================================


def test_seal_ohlcv_drops_2025_rows_and_asserts() -> None:
    """Rows with open_ts >= 2025-01-01T00:00Z (exact boundary and after) must be dropped."""
    df = make_15m_frame(n_bars=200, start="2024-12-20", seed=3)
    poison = df.iloc[[-1, -1]].copy()
    poison["open_ts"] = [ab.SEAL_TS_MS, ab.SEAL_TS_MS + 86_400_000]  # boundary + one day into 2025
    poison["open"] = poison["high"] = poison["low"] = poison["close"] = 1e9
    poison["volume"] = 1e12
    combined = pd.concat([df, poison], ignore_index=True)
    assert int(combined["open_ts"].max()) >= ab.SEAL_TS_MS  # the poison rows really are in the input

    sealed = ab.seal_ohlcv(combined)
    assert int(sealed["open_ts"].max()) < ab.SEAL_TS_MS
    assert len(sealed) == len(df)
    assert float(sealed["close"].max()) < 1e6
    ab.assert_sealed(sealed)


def test_assert_sealed_raises_on_2025_row() -> None:
    df = make_15m_frame(n_bars=10, start="2024-12-31T21:30:00Z", seed=1)
    ab.assert_sealed(df)  # all 10 bars are still in 2024
    df.loc[len(df)] = {
        "open_ts": ab.SEAL_TS_MS,
        "open": 1.0,
        "high": 1.0,
        "low": 1.0,
        "close": 1.0,
        "volume": 1.0,
        "taker_buy_base": 0.5,
    }
    with pytest.raises(ab.SealViolationError):
        ab.assert_sealed(df)


def test_parquet_loader_seals_2025(tmp_path: Path) -> None:
    """load_ohlcv_parquet must clip 2025 rows read from disk (tmp_path synthetic parquet)."""
    df = make_15m_frame(n_bars=200, start="2024-12-25", seed=9)
    poison = df.iloc[[-1, -1]].copy()
    poison["open_ts"] = [ab.SEAL_TS_MS, ab.SEAL_TS_MS + 900_000]
    poison["close"] = 1e9
    path = tmp_path / "15m.parquet"
    pd.concat([df, poison], ignore_index=True).to_parquet(path, index=False)
    loaded = ab.load_ohlcv_parquet(path)
    assert int(loaded["open_ts"].max()) < ab.SEAL_TS_MS
    assert float(loaded["close"].max()) < 1e6
    assert len(loaded) == len(df)


def test_2025_row_never_reaches_strategy_code(tmp_path: Path) -> None:
    """End-to-end: a 2025 row planted on disk never reaches the 30m frame or any strategy."""
    root = tmp_path / "data"
    perp = root / "canonical" / "BTC" / "perp"
    perp.mkdir(parents=True, exist_ok=True)
    df15 = make_15m_frame(n_bars=800, start="2024-12-01", seed=13)
    poison = df15.iloc[[-1]].copy()
    poison["open_ts"] = ab.SEAL_TS_MS  # exactly 2025-01-01T00:00Z
    poison["open"] = poison["high"] = poison["low"] = poison["close"] = 1e9
    pd.concat([df15, poison], ignore_index=True).to_parquet(perp / "15m.parquet", index=False)

    frames, funding, missing, btc_1h, missing_files = ab.load_coin_frames(root, coins=("BTC",))
    assert "BTC" in frames
    assert int(frames["BTC"]["open_ts"].max()) < ab.SEAL_TS_MS
    assert float(frames["BTC"]["close"].max()) < 1e6
    assert "BTC" in missing  # no funding file was written -> flagged, charged 0.0
    assert funding["BTC"].empty
    assert missing_files == {}

    # Wrap build_signals so we can prove the 2025 row never reaches a strategy function
    seen = {"max_ts": 0, "calls": 0}
    original = ab.build_signals

    def wrapped(strategy_id: str, df30: pd.DataFrame, btc_filter=None) -> ab.SignalSet:  # type: ignore[no-untyped-def]
        seen["max_ts"] = max(seen["max_ts"], int(df30["open_ts"].max()))
        seen["calls"] += 1
        return original(strategy_id, df30, btc_filter=btc_filter)

    ab.build_signals = wrapped  # type: ignore[assignment]
    try:
        results, daily, stats = ab.run_all_strategies(frames, funding, btc_filter=None, coins=("BTC",))
    finally:
        ab.build_signals = original  # type: ignore[assignment]

    assert seen["calls"] > 0
    assert seen["max_ts"] < ab.SEAL_TS_MS
    assert set(ab.STRATEGY_IDS).issubset(set(results.keys()))
    assert results["_meta"]["funding_missing_flag"] is True
    assert "BTC" in results["_meta"]["funding_missing_coins"]
    assert stats["trades_simulated"] == sum(r["30bps"]["trades"] for k, r in results.items() if k != "_meta")


def test_funding_loader_seals_2025(tmp_path: Path) -> None:
    """Funding rows at/after 2025-01-01 must be dropped too."""
    fund = make_funding_frame(n=20, start="2024-12-30", rate=0.0001)
    fund.loc[len(fund)] = {"ts_ms": ab.SEAL_TS_MS, "rate": 9.99}
    path = tmp_path / "funding.parquet"
    fund.to_parquet(path, index=False)
    out, reason = ab.load_funding_parquet(path)
    assert reason is None
    assert int(out["ts_ms"].max()) < ab.SEAL_TS_MS
    assert float(out["rate"].max()) < 1.0


# =============================================================================
# 3. STOP-FIRST FILLS
# =============================================================================


def test_stop_first_when_sl_and_tp_hit_in_same_bar() -> None:
    """When a bar spans BOTH the stop and the target, the STOP must fill (long)."""
    n = 6
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0, 100.0, 101.0, 101.0, 101.0, 101.0],
            "high": [100.0, 110.0, 101.0, 101.0, 101.0, 101.0],
            "low": [100.0, 95.0, 101.0, 101.0, 101.0, 101.0],
            "close": [100.0, 105.0, 101.0, 101.0, 101.0, 101.0],
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    sig = ab.SignalSet(
        entry=np.array([1, 0, 0, 0, 0, 0], dtype=np.int8),
        sl=np.array([98.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        tp=np.array([104.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        time_stop_bars=5,
    )
    trades = ab.simulate_trades(df, sig, funding=None, fee_bps_rt=0.0)
    assert len(trades) == 1
    row = trades.iloc[0]
    assert row["exit_reason"] == "STOP"
    assert float(row["exit"]) == pytest.approx(98.0)
    assert float(row["gross_ret"]) == pytest.approx((98.0 - 100.0) / 100.0)
    assert float(row["r_gross"]) == pytest.approx(-1.0)


def test_stop_first_mirrored_for_shorts() -> None:
    """Short mirror: a bar spanning both SL(102) and TP(96) must fill the STOP."""
    n = 6
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0] * n,
            "high": [100.0, 110.0, 100.0, 100.0, 100.0, 100.0],
            "low": [100.0, 90.0, 100.0, 100.0, 100.0, 100.0],
            "close": [100.0] * n,
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    sig = ab.SignalSet(
        entry=np.array([-1, 0, 0, 0, 0, 0], dtype=np.int8),
        sl=np.array([102.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        tp=np.array([96.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        time_stop_bars=5,
    )
    trades = ab.simulate_trades(df, sig, funding=None, fee_bps_rt=0.0)
    assert len(trades) == 1
    assert trades.iloc[0]["exit_reason"] == "STOP"
    assert float(trades.iloc[0]["exit"]) == pytest.approx(102.0)
    assert float(trades.iloc[0]["r_gross"]) == pytest.approx(-1.0)


def test_target_fills_when_only_target_touched() -> None:
    """Sanity check the win path: TP filled at 104 with a 1-wide stop -> R = +4."""
    n = 6
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0, 100.0, 100.0, 100.0, 100.0, 100.0],
            "high": [100.0, 105.0, 100.0, 100.0, 100.0, 100.0],
            "low": [100.0, 99.5, 100.0, 100.0, 100.0, 100.0],
            "close": [100.0, 104.0, 100.0, 100.0, 100.0, 100.0],
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    sig = ab.SignalSet(
        entry=np.array([1, 0, 0, 0, 0, 0], dtype=np.int8),
        sl=np.array([99.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        tp=np.array([104.0, np.nan, np.nan, np.nan, np.nan, np.nan]),
        time_stop_bars=5,
    )
    trades = ab.simulate_trades(df, sig, funding=None, fee_bps_rt=0.0)
    assert len(trades) == 1
    assert trades.iloc[0]["exit_reason"] == "TARGET"
    assert float(trades.iloc[0]["r_gross"]) == pytest.approx(4.0)


def test_entries_fill_at_next_bar_open_not_signal_close() -> None:
    """A signal on bar t must enter at bar t+1's open, never at bar t's close."""
    n = 4
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0, 111.0, 112.0, 113.0],
            "high": [110.0, 120.0, 112.0, 113.0],
            "low": [99.0, 100.0, 110.0, 112.0],
            "close": [105.0, 115.0, 111.0, 112.0],
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    sig = ab.SignalSet(
        entry=np.array([1, 0, 0, 0], dtype=np.int8),
        sl=np.array([99.0, np.nan, np.nan, np.nan]),
        tp=np.array([130.0, np.nan, np.nan, np.nan]),
        time_stop_bars=2,
    )
    trades = ab.simulate_trades(df, sig, funding=None, fee_bps_rt=0.0)
    assert len(trades) == 1
    assert float(trades.iloc[0]["entry"]) == pytest.approx(111.0)  # bar 1 open, not bar 0 close (105)
    assert trades.iloc[0]["entry_ts"] == pd.Timestamp(ab.BAR_MS, unit="ms", tz="UTC")


def test_non_overlapping_trades_per_coin() -> None:
    """A new signal only counts after the previous trade's exit bar (no pyramiding)."""
    n = 8
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0] * n,
            "high": [100.5] * n,
            "low": [99.5] * n,
            "close": [100.0] * n,
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    entry = np.zeros(n, dtype=np.int8)
    entry[0] = 1
    entry[1] = 1  # while the first trade is open -> must be ignored
    entry[4] = 1  # after the first trade's exit -> counts
    sig = ab.SignalSet(
        entry=entry,
        sl=np.full(n, 98.0),
        tp=np.full(n, 104.0),
        time_stop_bars=2,
    )
    trades = ab.simulate_trades(df, sig, funding=None, fee_bps_rt=0.0)
    assert len(trades) == 2
    assert int(trades.iloc[0]["bars_held"]) == 2
    assert trades.iloc[1]["entry_ts"] == pd.Timestamp(5 * ab.BAR_MS, unit="ms", tz="UTC")


# =============================================================================
# 4. FEE MATH: 14 vs 30 BPS DIFFERS BY EXACTLY 16 BPS PER ROUND TRIP
# =============================================================================


def test_fee_math_14_vs_30_bps_exactly_16_bps_per_round_trip() -> None:
    """Repriced trades differ by exactly 16 bps of return and the matching R difference."""
    df = make_30m_frame(n_bars=600, seed=31)
    sig = ab.build_signals("EMA9_CROSS_VOL", df)
    tr = ab.simulate_trades(df, sig, funding=make_funding_frame(), fee_bps_rt=0.0)
    assert len(tr) > 0, "synthetic frame should produce trades"
    assert float(tr["fee_ret"].iloc[0]) == pytest.approx(0.0)

    tr14 = ab.reprice_trades(tr, 14.0)
    tr30 = ab.reprice_trades(tr, 30.0)
    diff = tr14["net_ret"].to_numpy() - tr30["net_ret"].to_numpy()
    assert np.allclose(diff, 0.0016, atol=1e-15, rtol=0.0)
    assert np.allclose(tr14["fee_ret"].to_numpy(), 0.0014, atol=1e-15, rtol=0.0)
    assert np.allclose(tr30["fee_ret"].to_numpy(), 0.0030, atol=1e-15, rtol=0.0)
    r_diff = tr14["r_net"].to_numpy() - tr30["r_net"].to_numpy()
    assert np.allclose(r_diff, 0.0016 / tr["risk_frac"].to_numpy(), atol=1e-12, rtol=0.0)


def test_fee_math_full_simulation_14_vs_30_bps() -> None:
    """End-to-end: simulate_trades at 30 vs 14 bps differs by exactly 16 bps on the same fills."""
    df = make_30m_frame(n_bars=600, seed=41)
    sig = ab.build_signals("EMA9_CROSS_VOL", df)
    fund = make_funding_frame()
    tr14 = ab.simulate_trades(df, sig, funding=fund, fee_bps_rt=14.0)
    tr30 = ab.simulate_trades(df, sig, funding=fund, fee_bps_rt=30.0)
    assert len(tr14) > 0, "synthetic frame should produce trades"
    assert len(tr14) == len(tr30)
    assert np.allclose(tr14["entry"].to_numpy(), tr30["entry"].to_numpy())
    assert np.allclose(tr14["exit"].to_numpy(), tr30["exit"].to_numpy())
    assert np.allclose(tr30["net_ret"].to_numpy() - tr14["net_ret"].to_numpy(), -0.0016, atol=1e-15, rtol=0.0)
    assert np.allclose(tr14["gross_ret"].to_numpy(), tr30["gross_ret"].to_numpy())
    assert np.allclose(tr14["funding_ret"].to_numpy(), tr30["funding_ret"].to_numpy())


# =============================================================================
# 5. VALUE AREA / POC CORRECTNESS ON A HAND-BUILT PROFILE
# =============================================================================


def test_value_area_and_poc_on_hand_built_profile() -> None:
    """A 10-bin profile with a clear peak: POC, VAH and VAL must match the hand calculation."""
    profile = np.array([1.0, 1.0, 1.0, 1.0, 30.0, 50.0, 20.0, 1.0, 1.0, 1.0])
    edges = np.arange(11, dtype=float)  # bin i covers [i, i+1]
    assert float(profile.sum()) == pytest.approx(107.0)

    poc, vah, val = ab.value_area_from_profile(profile, edges, vol_pct=0.70)
    assert poc == pytest.approx(5.5)  # centre of the highest-volume bin (bin 5)
    # target = 74.9: bin 5 (50) + richer neighbour bin 4 (30) = 80 >= 74.9 -> VA = bins 4..5
    assert val == pytest.approx(4.0)
    assert vah == pytest.approx(6.0)


def test_value_area_tie_breaks_to_lower_bin() -> None:
    """Tied POC bins resolve to the lower bin and the richer-neighbour loop stays deterministic."""
    profile = np.array([10.0, 10.0, 10.0, 0.0])
    edges = np.array([0.0, 2.0, 4.0, 6.0, 8.0])
    poc, vah, val = ab.value_area_from_profile(profile, edges, vol_pct=0.5)
    assert poc == pytest.approx(1.0)  # bin 0 = [0, 2]
    # target = 15: bin 0 (10) + bin 1 (10) = 20 >= 15 -> VA = bins 0..1
    assert val == pytest.approx(0.0)
    assert vah == pytest.approx(4.0)


def test_value_area_from_profile_degenerate_inputs() -> None:
    nan = float("nan")
    p, h, l = ab.value_area_from_profile(np.zeros(4), np.arange(5, dtype=float))
    assert np.isnan(p) and np.isnan(h) and np.isnan(l)
    p, h, l = ab.value_area_from_profile(np.array([]), np.array([0.0]))
    assert np.isnan(p) and np.isnan(h) and np.isnan(l)
    p, h, l = ab.value_area_from_profile(np.ones(3), np.array([0.0, 1.0]))  # mismatched edges
    assert np.isnan(p) and np.isnan(h) and np.isnan(l) and nan != nan


def test_rolling_value_area_on_hand_built_window() -> None:
    """rolling_value_area uses the PRIOR lookback bars only and matches the hand calculation."""
    high = np.array([11.0, 21.0, 31.0, 41.0, 12.0, 13.0])
    low = np.array([9.0, 19.0, 29.0, 39.0, 10.0, 11.0])
    close = np.array([10.0, 20.0, 30.0, 40.0, 11.0, 12.0])
    vol = np.ones(6, dtype=float)
    va = ab.rolling_value_area(high, low, close, vol, lookback=4, vol_pct=0.70, bins=4)
    assert np.isnan(va["poc"][0]) and np.isnan(va["poc"][3])
    assert not np.isnan(va["poc"][4])
    # bar 4 sees bars 0..3 only: range [9, 41] -> edges 9, 17, 25, 33, 41; closes 10, 20, 30, 40
    # fall in bins 0, 1, 2, 3 with one unit of volume each
    assert va["poc"][4] == pytest.approx(13.0)  # centre of bin 0 = [9, 17] (ties -> lowest bin)
    # target = 4 * 0.7 = 2.8 -> bin 0 (1) + bin 1 (1) + bin 2 (1) = 3 >= 2.8 -> val 9, vah 33
    assert va["val"][4] == pytest.approx(9.0)
    assert va["vah"][4] == pytest.approx(33.0)
    # bar 5 sees bars 1..4 instead (closes 20, 30, 40, 11) -> the POC moves up
    assert va["poc"][5] > va["poc"][4]


def test_va_overlap_pct_basic() -> None:
    assert ab.va_overlap_pct(0.0, 10.0, 0.0, 10.0) == pytest.approx(100.0)
    assert ab.va_overlap_pct(0.0, 10.0, 10.0, 20.0) == pytest.approx(0.0)
    assert ab.va_overlap_pct(5.0, 10.0, 0.0, 10.0) == pytest.approx(50.0)  # inter 5 / union 10
    assert np.isnan(ab.va_overlap_pct(np.nan, 10.0, 0.0, 10.0))


def test_ob_fvg_choch_vol_mechanics_on_hand_built_frame() -> None:
    """A hand-built bullish FVG + bearish OB + swing-low CHoCH + volume prints exactly one long."""
    n = 25
    df = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0] * n,
            "high": [100.1] * n,
            "low": [99.9] * n,
            "close": [100.0] * n,
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    # bar 19: the order block - the last bearish candle before the impulse, and the swing low
    df.loc[19, ["open", "high", "low", "close"]] = [100.0, 100.1, 99.0, 99.4]
    # bar 20: the impulse
    df.loc[20, ["open", "high", "low", "close"]] = [99.4, 101.5, 99.3, 101.4]
    # bar 21: trades wholly above bar 19, leaving the 3-bar gap, on high volume
    df.loc[21, ["open", "high", "low", "close"]] = [101.4, 102.6, 100.9, 102.5]
    df.loc[21, ["volume", "taker_buy_base", "delta"]] = [100.0, 80.0, 60.0]
    # A bar no market can print (low above open) once hid a rule that never fires on real data.
    assert (df["low"] <= df[["open", "close"]].min(axis=1)).all()
    assert (df["high"] >= df[["open", "close"]].max(axis=1)).all()

    sig = ab.ob_fvg_choch_vol_signals(df)
    assert int(sig.entry[21]) == 1
    assert int((sig.entry != 0).sum()) == 1
    assert float(sig.sl[21]) < float(df["close"].iloc[21])
    assert float(sig.tp[21]) > float(df["close"].iloc[21])


# =============================================================================
# 6. LEDGER APPEND / --no-record WRITES NOTHING
# =============================================================================


def _fake_summary() -> Dict[str, object]:
    """A minimal summary document shaped like `run_backtest`'s output."""
    strategies: Dict[str, object] = {}
    dsr: Dict[str, object] = {}
    verdict: Dict[str, object] = {}
    for sid in ab.STRATEGY_IDS:
        strategies[sid] = {
            "14bps": {
                "trades": 10,
                "win_rate": 0.4,
                "mean_r_net": 0.05,
                "mean_r_gross": 0.10,
                "total_return_1pct": 0.05,
                "sharpe": 0.5,
                "max_dd": -0.02,
            },
            "30bps": {
                "trades": 10,
                "win_rate": 0.4,
                "mean_r_net": 0.01,
                "mean_r_gross": 0.10,
                "total_return_1pct": 0.01,
                "sharpe": 0.2,
                "max_dd": -0.03,
                "yearly_mean_r_net": {y: 0.01 for y in ab.YEAR_LABELS},
                "positive_years": 5,
            },
        }
        dsr[sid] = {"14bps": {"dsr_prob": 0.99, "n_trials": 190}, "30bps": {"dsr_prob": 0.96, "n_trials": 190}}
        verdict[sid] = {"verdict": "PASS", "failed_conditions": [], "classification": "edge"}
    return {"strategies": strategies, "dsr": dsr, "verdict": verdict}


def test_build_ledger_entries_continues_h_numbering(tmp_path: Path) -> None:
    ledger_path = tmp_path / "research_ledger.jsonl"
    ledger_path.write_text(
        json.dumps(
            {
                "id": "H-011",
                "date": "2026-12-14",
                "family": "x",
                "name": "seed",
                "trials_consumed": 2,
                "status": "PROMOTED_BASELINE",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    ledger = load_ledger(ledger_path)
    entries = ab.build_ledger_entries(_fake_summary(), ledger, "2026-12-21")
    assert [e["id"] for e in entries] == ["H-AMT-12", "H-AMT-13", "H-AMT-14", "H-AMT-15", "H-AMT-16"]
    for e in entries:
        assert e["family"] == ab.FAMILY
        assert e["status"] == "CANDIDATE_CLOCK_A_PASS"
        assert e["trials_consumed"] == 1
        assert e["date"] == "2026-12-21"
        assert isinstance(e["summary"], str) and e["summary"]
        assert e["trials_total_before"] == 2
        assert e["trials_total_after"] == 2 + len(ab.STRATEGY_IDS)


def test_build_ledger_entries_marks_rejected() -> None:
    summary = _fake_summary()
    for sid in ab.STRATEGY_IDS:
        summary["verdict"][sid] = {"verdict": "REJECTED", "failed_conditions": ["mean_net_r_30bps<=0"], "classification": "trap"}
    entries = ab.build_ledger_entries(summary, [], "2026-12-21")
    assert all(e["status"] == "REJECTED_DEAD_END" for e in entries)


def test_no_record_writes_nothing_to_ledger(tmp_path: Path) -> None:
    """End-to-end: run_backtest(record=False) leaves the ledger untouched, --no-record does too."""
    root = tmp_path / "data"
    write_synthetic_canonical(root)
    ledger_path = tmp_path / "research_ledger.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    out_path = tmp_path / "summary.json"

    doc = ab.run_backtest(
        data_dir=root,
        coins=("BTC", "ETH"),
        ledger_path=ledger_path,
        record=False,
        out_path=out_path,
    )
    assert ledger_path.read_text(encoding="utf-8") == ""
    assert out_path.exists()
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    assert saved["window"] == "2020-01-01..2024-12-31"
    assert set(saved["strategies"].keys()) == set(ab.STRATEGY_IDS)
    assert doc["coins"] == ["BTC", "ETH"]

    # CLI wiring: --no-record must map to record=False
    called: Dict[str, object] = {}

    def fake_run_backtest(data_dir, coins, ledger_path, record, out_path):  # type: ignore[no-untyped-def]
        called["record"] = record
        called["coins"] = list(coins)
        return {"ok": True}

    monkey = ab.run_backtest
    ab.run_backtest = fake_run_backtest  # type: ignore[assignment]
    try:
        rc = ab.main(
            [
                "run",
                "--coins",
                "BTC,ETH",
                "--no-record",
                "--ledger",
                str(ledger_path),
                "--out",
                str(tmp_path / "summary2.json"),
                "--data-dir",
                str(root),
            ]
        )
    finally:
        ab.run_backtest = monkey  # type: ignore[assignment]
    assert rc == 0
    assert called["record"] is False
    assert called["coins"] == ["BTC", "ETH"]
    assert ledger_path.read_text(encoding="utf-8") == ""


def test_record_appends_one_entry_per_strategy(tmp_path: Path) -> None:
    """record=True appends exactly one H-AMT entry per strategy (PASS and FAIL alike)."""
    root = tmp_path / "data"
    write_synthetic_canonical(root)
    ledger_path = tmp_path / "research_ledger.jsonl"
    ledger_path.write_text(
        json.dumps({"id": "H-011", "date": "2026-12-14", "family": "x", "name": "seed", "trials_consumed": 2, "status": "PROMOTED_BASELINE"})
        + "\n",
        encoding="utf-8",
    )
    ab.run_backtest(
        data_dir=root,
        coins=("BTC", "ETH"),
        ledger_path=ledger_path,
        record=True,
        out_path=tmp_path / "summary.json",
    )
    rows = load_ledger(ledger_path)
    assert len(rows) == 1 + len(ab.STRATEGY_IDS)
    added = rows[1:]
    assert [r["id"] for r in added] == ["H-AMT-12", "H-AMT-13", "H-AMT-14", "H-AMT-15", "H-AMT-16"]
    for r in added:
        assert r["family"] == ab.FAMILY
        assert r["status"] in ("CANDIDATE_CLOCK_A_PASS", "REJECTED_DEAD_END")
        assert r["trials_consumed"] == 1
        assert r["summary"]
    # PASS must map to CANDIDATE_CLOCK_A_PASS, everything else to REJECTED_DEAD_END
    for r in added:
        expected = "CANDIDATE_CLOCK_A_PASS" if r["verdict"] == "PASS" else "REJECTED_DEAD_END"
        assert r["status"] == expected


# =============================================================================
# EXTRA: VERDICT / CLASSIFICATION / METRIC / FUNDING HELPERS
# =============================================================================


def test_evaluate_verdict_requires_all_three_conditions() -> None:
    good = {"mean_r_net": 0.01, "positive_years": 4}
    assert ab.evaluate_verdict(good, 0.95)[0] == "PASS"
    v, failed = ab.evaluate_verdict({"mean_r_net": -0.01, "positive_years": 5}, 0.99)
    assert v == "REJECTED" and "mean_net_r_30bps<=0" in failed
    v, failed = ab.evaluate_verdict({"mean_r_net": 0.02, "positive_years": 3}, 0.99)
    assert v == "REJECTED" and "positive_years<4" in failed
    v, failed = ab.evaluate_verdict({"mean_r_net": 0.02, "positive_years": 5}, 0.94)
    assert v == "REJECTED" and "dsr_prob<0.95" in failed


def test_classify_strategy_edge_execution_context_trap() -> None:
    assert ab.classify_strategy({"mean_r_gross": 0.05, "mean_r_net": 0.02}) == "edge"
    assert ab.classify_strategy({"mean_r_gross": 0.05, "mean_r_net": -0.01, "gross_t_stat": 3.4}) == "execution_context"
    assert ab.classify_strategy({"mean_r_gross": 0.01, "mean_r_net": -0.10, "gross_t_stat": 0.7}) == "no_edge"
    # A trap is a repeatable loss: a gross mean inside the noise is "no_edge", not a trap.
    assert ab.classify_strategy({"mean_r_gross": -0.05, "mean_r_net": -0.10, "gross_t_stat": -3.0}) == "trap"
    assert ab.classify_strategy({"mean_r_gross": -0.03, "mean_r_net": -0.10, "gross_t_stat": -0.8}) == "no_edge"
    assert ab.classify_strategy({"mean_r_gross": 0.0, "mean_r_net": 0.0}) == "no_edge"


def test_compute_metrics_empty_and_basic() -> None:
    empty = ab.compute_metrics(pd.DataFrame())
    assert empty["trades"] == 0 and empty["sharpe"] == 0.0
    assert set(empty["yearly_mean_r_net"].keys()) == set(ab.YEAR_LABELS)

    df = make_30m_frame(n_bars=600, seed=51)
    tr = ab.simulate_trades(df, ab.build_signals("BREAKOUT_VOL", df), funding=None, fee_bps_rt=30.0)
    m = ab.compute_metrics(tr)
    assert m["trades"] == len(tr)
    assert 0.0 <= m["win_rate"] <= 1.0
    assert len(tr) > 0, "no trades: the metric check would be empty"
    assert m["mean_net_ret"] == pytest.approx(float(tr["net_ret"].mean()), abs=1e-5)


def test_resample_15m_to_30m_drops_incomplete_bucket_and_keeps_left_label() -> None:
    """30m bars are left-labelled and a bucket with a single 15m child is dropped."""
    df15 = pd.DataFrame(
        {
            "open_ts": [0, 900_000, 1_800_000],  # the 2nd bucket has only one 15m child
            "open": [1.0, 2.0, 3.0],
            "high": [2.0, 3.0, 4.0],
            "low": [0.5, 1.5, 2.5],
            "close": [1.5, 2.5, 3.5],
            "volume": [10.0, 20.0, 30.0],
            "taker_buy_base": [4.0, 9.0, 12.0],
        }
    )
    out = ab.resample_15m_to_30m(df15)
    assert len(out) == 1
    row = out.iloc[0]
    assert int(row["open_ts"]) == 0  # left-labelled
    assert float(row["open"]) == pytest.approx(1.0)
    assert float(row["high"]) == pytest.approx(3.0)
    assert float(row["low"]) == pytest.approx(0.5)
    assert float(row["close"]) == pytest.approx(2.5)
    assert float(row["volume"]) == pytest.approx(30.0)
    assert float(row["taker_buy_base"]) == pytest.approx(13.0)
    assert float(row["delta"]) == pytest.approx(2 * 13.0 - 30.0)


def test_funding_is_charged_to_longs_and_paid_to_shorts() -> None:
    """Positive funding: a long pays (net negative), a short receives (net positive)."""
    n = 4
    base = pd.DataFrame(
        {
            "open_ts": np.arange(n, dtype=np.int64) * ab.BAR_MS,
            "open": [100.0] * n,
            "high": [100.0] * n,
            "low": [100.0] * n,
            "close": [100.0] * n,
            "volume": [10.0] * n,
            "taker_buy_base": [5.0] * n,
            "delta": [0.0] * n,
        }
    )
    fund = pd.DataFrame({"ts_ms": np.array([ab.BAR_MS, 2 * ab.BAR_MS], dtype=np.int64), "rate": [0.001, 0.001]})
    long_sig = ab.SignalSet(
        entry=np.array([1, 0, 0, 0], dtype=np.int8),
        sl=np.array([99.0, np.nan, np.nan, np.nan]),
        tp=np.array([104.0, np.nan, np.nan, np.nan]),
        time_stop_bars=3,
    )
    short_sig = ab.SignalSet(
        entry=np.array([-1, 0, 0, 0], dtype=np.int8),
        sl=np.array([101.0, np.nan, np.nan, np.nan]),
        tp=np.array([96.0, np.nan, np.nan, np.nan]),
        time_stop_bars=3,
    )
    tr_long = ab.simulate_trades(base, long_sig, funding=fund, fee_bps_rt=0.0)
    tr_short = ab.simulate_trades(base, short_sig, funding=fund, fee_bps_rt=0.0)
    assert len(tr_long) == 1 and len(tr_short) == 1
    assert float(tr_long.iloc[0]["funding_ret"]) == pytest.approx(0.002)
    assert float(tr_long.iloc[0]["net_ret"]) == pytest.approx(-0.002)
    assert float(tr_short.iloc[0]["funding_ret"]) == pytest.approx(-0.002)
    assert float(tr_short.iloc[0]["net_ret"]) == pytest.approx(0.002)


def test_funding_loader_handles_unknown_schema(tmp_path: Path) -> None:
    """Funding columns are detected defensively; an unknown schema flags the coin."""
    bad = tmp_path / "funding.parquet"
    pd.DataFrame({"foo": [1, 2], "bar": ["a", "b"]}).to_parquet(bad, index=False)
    out, reason = ab.load_funding_parquet(bad)
    assert out.empty
    assert reason is not None and "unrecognised" in reason

    missing, reason2 = ab.load_funding_parquet(tmp_path / "nope.parquet")
    assert missing.empty and reason2 is not None and "missing file" in reason2

    # Alternative column names are accepted
    alt = tmp_path / "funding_alt.parquet"
    pd.DataFrame({"timestamp": [1_700_000_000_000], "fundingRate": [0.0001]}).to_parquet(alt, index=False)
    out2, reason3 = ab.load_funding_parquet(alt)
    assert reason3 is None and len(out2) == 1 and float(out2["rate"].iloc[0]) == pytest.approx(0.0001)


def test_crossover_is_an_honest_not_run_stub() -> None:
    res = ab.run_crossover_test()
    assert res["status"] == "NOT_RUN"
    assert "question" in res and res["reason"]


def test_gross_t_stat_does_not_count_the_same_day_twice():
    """Eight coins signalling on one day are close to one bet, not eight independent ones."""
    rng = np.random.default_rng(3)
    days = pd.date_range("2021-01-01", periods=200, freq="D", tz="UTC")
    day_r = rng.normal(0.1, 1.0, len(days))

    def table(copies: int) -> pd.DataFrame:
        ts = np.repeat(days.to_numpy(), copies)
        r = np.repeat(day_r, copies)
        return pd.DataFrame(
            {
                "entry_ts": pd.to_datetime(ts, utc=True), "exit_ts": pd.to_datetime(ts, utc=True), "year": 2021, "r_gross": r, "r_net": r,
                "gross_ret": r / 100.0, "net_ret": r / 100.0, "funding_ret": 0.0,
            }
        )

    one, eight = (ab.compute_metrics(table(n))["gross_t_stat"] for n in (1, 8))
    assert one == pytest.approx(day_r.mean() / (day_r.std(ddof=1) / math.sqrt(len(days))), abs=0.01)
    assert eight == pytest.approx(one, abs=0.01), "copying each trade eight times adds no evidence"


def test_run_refuses_to_record_when_the_btc_filter_is_missing(tmp_path, monkeypatch):
    frames = {"SOL": pd.DataFrame({"open_ts": [0]})}
    monkeypatch.setattr(ab, "load_coin_frames", lambda *a, **k: (frames, {}, {}, pd.DataFrame(), {"BTC": "missing"}))
    ledger = tmp_path / "ledger.jsonl"
    with pytest.raises(ValueError, match="BTC 1h"):
        ab.run_backtest(data_dir=tmp_path, coins=("SOL",), ledger_path=ledger, record=True, out_path=None)
    assert not ledger.exists()


def test_btc_filter_uses_only_1h_bars_already_closed_at_the_decision() -> None:
    """The 1h -> 30m alignment, checked bar by bar against a direct as-of lookup."""
    start_ms = int(pd.Timestamp("2024-01-01", tz="UTC").timestamp() * 1000)
    hours = 300
    close = 100.0 + np.cumsum(np.random.default_rng(11).normal(0.0, 1.0, hours))
    btc = pd.DataFrame({"open_ts": start_ms + np.arange(hours, dtype=np.int64) * 3_600_000, "close": close})
    df30 = pd.DataFrame({"open_ts": start_ms + np.arange(2 * hours, dtype=np.int64) * ab.BAR_MS})
    got = ab.align_btc_filter(ab.build_btc_filter_series(btc), df30)
    ema = btc["close"].ewm(span=50, adjust=False).mean()
    checked = 0
    for t in range(200, 2 * hours):  # after the EMA warm-up
        decision_ms = int(df30["open_ts"].iloc[t]) + ab.BAR_MS
        last = int(np.nonzero(btc["open_ts"].to_numpy() + 3_600_000 <= decision_ms)[0][-1])
        assert bool(got[t]) == bool(close[last] > ema.iloc[last]), t
        checked += 1
    assert checked == 400 and 0 < int(got[200:].sum()) < 400, "the filter must be both on and off here"


def test_profit_is_booked_on_the_day_the_trade_closes() -> None:
    trades = pd.DataFrame(
        {
            "entry_ts": pd.to_datetime(["2021-03-01 20:00", "2021-03-04 01:00"], utc=True),
            "exit_ts": pd.to_datetime(["2021-03-02 05:00", "2021-03-04 09:00"], utc=True),
            "r_net": [2.0, -1.0],
        }
    )
    eq = ab.daily_equity_from_trades(trades)
    assert [d.strftime("%m-%d") for d in eq.index] == ["03-02", "03-03", "03-04"]
    assert eq.to_numpy() == pytest.approx([1.02, 1.02, 1.02 * 0.99])


def test_parity_windows_give_the_signal_the_rust_detector_is_held_to() -> None:
    """The same windows `crates/august-core/tests/amt_parity.rs` replays: change the rule on one
    side only and one of the two tests goes red."""
    path = Path(__file__).parents[2] / "crates/august-core/tests/fixtures/quant/amt_parity.json"
    cases = json.loads(path.read_text(encoding="utf-8"))
    assert len(cases) > 50
    for i, case in enumerate(cases):
        cols = ("open_ts", "open", "high", "low", "close", "volume", "taker_buy_base")
        df = pd.DataFrame(case["bars"], columns=cols)
        assert int(df["open_ts"].max()) < ab.SEAL_TS_MS
        assert int(ab.amt_full_2step_signals(df).entry[-1]) == case["sig"], (i, case["coin"], case["kind"])
