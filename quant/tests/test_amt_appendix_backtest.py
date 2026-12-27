"""Unit tests for `quant/amt_appendix_backtest.py` (strict causality, 2025 seal, signal fidelity)."""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from quant import amt_appendix_backtest as ax
from quant import amt_backtest as ab
from quant.tests.test_amt_backtest import make_15m_frame, make_30m_frame, write_synthetic_canonical


def test_resample_15m_to_90m_requires_all_six_children() -> None:
    df15 = make_15m_frame(n_bars=11, start="2024-01-01", seed=1)
    # 6 complete bars in bucket 0, only 5 in bucket 1 -> 1 closed 90m bar
    out = ax.resample_15m_to_90m(df15)
    assert len(out) == 1
    assert out.iloc[0]["open_ts"] == df15.iloc[0]["open_ts"]
    assert out.iloc[0]["close"] == pytest.approx(df15.iloc[5]["close"])
    assert out.iloc[0]["high"] == pytest.approx(df15.iloc[:6]["high"].max())
    assert out.iloc[0]["low"] == pytest.approx(df15.iloc[:6]["low"].min())


def test_align_htf_ema9_bias_strictly_causal() -> None:
    df15_full = make_15m_frame(n_bars=300, start="2024-01-01", seed=2)
    for cut in (210, 213):  # exact 90m boundary AND mid-bucket cut
        df15_pre = df15_full.iloc[:cut].copy()
        b_pre = ax.align_htf_ema9_bias(ax.resample_15m_to_90m(df15_pre), df15_pre, ax.BAR_90M_MS, ax.BAR_15M_MS)
        b_full = ax.align_htf_ema9_bias(ax.resample_15m_to_90m(df15_full), df15_full, ax.BAR_90M_MS, ax.BAR_15M_MS)
        assert np.array_equal(b_pre, b_full[:cut])


def test_hidden_delta_div_fires_on_synthetic_absorption_and_is_causal() -> None:
    df = make_30m_frame(n_bars=120, start="2024-01-01", seed=3)
    # Build an explicit green candle with narrow spread, extreme volume, negative delta above POC
    df["open"] = 100.0
    df["close"] = 100.1
    df["high"] = 101.0
    df["low"] = 99.0
    df["volume"] = 50.0
    df["taker_buy_base"] = 25.0
    idx = 80
    df.loc[idx, ["open", "high", "low", "close", "volume", "taker_buy_base"]] = [100.5, 100.7, 100.4, 100.6, 200.0, 20.0]
    df["delta"] = 2.0 * df["taker_buy_base"] - df["volume"]

    sig_pre = ax.hidden_delta_div_signals(df.iloc[: idx + 1].copy())
    sig_full = ax.hidden_delta_div_signals(df)
    assert int(sig_pre.entry[idx]) == -1
    assert np.array_equal(sig_pre.entry, sig_full.entry[: idx + 1])


def test_amt_direct_override_bounded_and_causal() -> None:
    df = make_30m_frame(n_bars=120, start="2024-01-01", seed=4)
    # Flat balance around 100..102 so VAL ~ 100.3, POC ~ 101.0, VAH ~ 101.7
    rng = np.random.default_rng(4)
    base = 101.0 + rng.uniform(-0.8, 0.8, size=120)
    df["open"] = base
    df["close"] = base + 0.05
    df["high"] = np.maximum(df["open"], df["close"]) + 0.3
    df["low"] = np.minimum(df["open"], df["close"]) - 0.3
    df["volume"] = 50.0
    df["taker_buy_base"] = 25.0
    va = ab.rolling_value_area(
        df["high"].to_numpy(), df["low"].to_numpy(), df["close"].to_numpy(), df["volume"].to_numpy()
    )
    idx = 90
    val_t, poc_t = float(va["val"][idx]), float(va["poc"][idx])
    # Sweep below VAL, close slightly above VAL (< POC, within 0.5 ATR), strong body & positive delta
    o = val_t - 0.10
    c = min(poc_t - 0.05, val_t + 0.15)
    df.loc[idx, ["open", "low", "close", "high", "volume", "taker_buy_base"]] = [o, o - 0.02, c, c + 0.02, 200.0, 180.0]
    df["delta"] = 2.0 * df["taker_buy_base"] - df["volume"]

    sig_pre = ax.amt_direct_override_signals(df.iloc[: idx + 1].copy())
    sig_full = ax.amt_direct_override_signals(df)
    assert int(sig_pre.entry[idx]) == 1
    assert np.array_equal(sig_pre.entry, sig_full.entry[: idx + 1])


def test_mtf_ema9_6to1_causal_on_15m() -> None:
    df15 = make_15m_frame(n_bars=500, start="2024-01-01", seed=9)
    s_full = ax.mtf_ema9_6to1_signals(df15)
    for cut in (420, 423):  # exact 90m boundary AND mid-bucket cut
        s_pre = ax.mtf_ema9_6to1_signals(df15.iloc[:cut].copy())
        assert np.array_equal(s_pre.entry, s_full.entry[:cut])
        assert int((s_pre.entry != 0).sum()) >= 1


def test_end_to_end_appendix_respects_seal_and_no_record(tmp_path: Path) -> None:
    write_synthetic_canonical(tmp_path, coins=("BTC", "ETH"), n_15m=900)
    # Plant 2025 poison rows on disk to prove the hard 2025 seal drops them before any strategy sees them
    p15 = tmp_path / "canonical" / "BTC" / "perp" / "15m.parquet"
    df15 = pd.read_parquet(p15)
    poison = df15.iloc[[-1]].copy()
    poison["open_ts"] = ab.SEAL_TS_MS
    pd.concat([df15, poison], ignore_index=True).to_parquet(p15, index=False)

    frames15, frames30, _, _, _ = ax.load_appendix_frames(tmp_path, coins=("BTC", "ETH"))
    assert int(frames15["BTC"]["open_ts"].max()) < ab.SEAL_TS_MS
    assert int(frames30["BTC"]["open_ts"].max()) < ab.SEAL_TS_MS

    ledger_path = tmp_path / "ledger.jsonl"
    ledger_path.write_text('{"id":"H-AMT-16","trials_consumed":117}\n', encoding="utf-8")
    out_path = tmp_path / "summary.json"
    doc = ax.run_appendix_backtest(
        data_dir=tmp_path, coins=("BTC", "ETH"), ledger_path=ledger_path, record=False, out_path=out_path
    )
    assert set(doc["strategies"].keys()) == set(ax.APPENDIX_STRATEGY_IDS)
    assert out_path.exists()
    assert len(ledger_path.read_text(encoding="utf-8").splitlines()) == 1
