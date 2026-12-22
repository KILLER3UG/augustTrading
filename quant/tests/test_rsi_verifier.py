"""Unit tests for Clock A Immutable Non-Overfitting RSI Verifier & Research Ledger."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Dict

import numpy as np
import pandas as pd
import pytest

from quant import rsi_verifier as rv
from quant.quant_alpha_engine import prepare_matrix_panel


def _make_synthetic_perp_panel(n_days: int = 500, n_syms: int = 12, seed: int = 42) -> Dict[str, pd.DataFrame]:
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2022-01-01", periods=n_days, freq="D", tz="UTC")
    rows = []
    btc_ret = rng.normal(0.0005, 0.025, size=n_days)

    for i in range(n_syms):
        sym = "BTCUSDT" if i == 0 else f"COIN{i:02d}USDT"
        # Give alternating coins persistent funding carry + mild idio drift
        carry_bias = 0.0008 if (i % 2 == 0) else -0.0008
        idio = rng.normal(-0.5 * carry_bias, 0.03, size=n_days)
        rets = btc_ret if i == 0 else (0.7 * btc_ret + idio)
        close = 100.0 * np.cumprod(1.0 + np.clip(rets, -0.3, 0.3))
        fund = rng.normal(carry_bias, 0.0002, size=n_days)
        qvol = np.full(n_days, 50_000_000.0 + i * 1_000_000.0)
        for t in range(n_days):
            c = float(close[t])
            rows.append(
                {
                    "symbol": sym,
                    "day_utc": dates[t],
                    "open": c * 0.995,
                    "high": c * 1.02,
                    "low": c * 0.98,
                    "close": c,
                    "quote_volume": float(qvol[t]),
                    "fund": float(fund[t]),
                    "delisted": False,
                }
            )
    return prepare_matrix_panel(pd.DataFrame(rows), top_n=10, min_hist_days=35, min_vol30_usd=5_000_000.0)


def test_deflated_sharpe_ratio_penalizes_multiple_testing() -> None:
    rng = np.random.default_rng(7)
    # Strong steady edge
    strong = rng.normal(0.0015, 0.01, size=1000)
    dsr_1 = rv.compute_deflated_sharpe_ratio(strong, n_trials=1)
    dsr_50 = rv.compute_deflated_sharpe_ratio(strong, n_trials=50)
    dsr_500 = rv.compute_deflated_sharpe_ratio(strong, n_trials=500)
    assert dsr_1["dsr_prob"] > dsr_50["dsr_prob"] > dsr_500["dsr_prob"]
    assert dsr_1["dsr_prob"] > 0.99

    # Pure noise fails DSR cleanly
    noise = rng.normal(0.0, 0.01, size=1000)
    dsr_noise = rv.compute_deflated_sharpe_ratio(noise, n_trials=10)
    assert dsr_noise["dsr_prob"] < 0.50


def test_gate0_blocks_dead_end_family_from_ledger(tmp_path: Path) -> None:
    ledger_path = tmp_path / "ledger.jsonl"
    rv.append_ledger(
        {
            "id": "H-DEAD",
            "date": "2026-12-12",
            "family": "retail_chart_patterns",
            "name": "RSI fade",
            "trials_consumed": 10,
            "status": "REJECTED_DEAD_END",
        },
        ledger_path,
    )
    panel = _make_synthetic_perp_panel(n_days=220, n_syms=10)
    spec = rv.HypothesisSpec(
        id="V3-BAD",
        name="Another RSI fade",
        family="retail_chart_patterns",
        counterparty="none",
        mechanism="fade overbought RSI",
    )
    res = rv.verify_candidate_weights(spec, lambda p: p["close"] * 0.0, panel, ledger_path=ledger_path)
    assert res["verdict"] == "REJECTED_GATE0_POLICY"
    assert any("DEAD END" in e for e in res["gate0_errors"])


def test_gate1_catches_lookahead_leak_immediately(tmp_path: Path) -> None:
    ledger_path = tmp_path / "ledger.jsonl"
    panel = _make_synthetic_perp_panel(n_days=260, n_syms=10)

    def leaky_strategy(p: Dict[str, pd.DataFrame]) -> pd.DataFrame:
        # Deliberately peeks 1 day into the future!
        fut = p["close"].shift(-1) / p["close"] - 1.0
        w = np.sign(fut).fillna(0.0) * 0.05
        return w

    spec = rv.HypothesisSpec(
        id="V3-LEAK",
        name="Leaky oracle",
        family="synthetic_test_family",
        counterparty="future oracle",
        mechanism="cheating with shift(-1)",
    )
    res = rv.verify_candidate_weights(
        spec,
        leaky_strategy,
        panel,
        ledger_path=ledger_path,
        cutoffs=("2022-05-01", "2022-07-01"),
    )
    assert res["verdict"] == "FAIL_CAUSALITY_LEAK"
    assert res["causality"]["pass"] is False
    assert res["causality"]["max_abs_diff"] > rv.CAUSALITY_TOL
    # Verify failure was logged into the ledger honestly
    entries = rv.load_ledger(ledger_path)
    assert len(entries) == 1 and entries[0]["status"] == "FAIL_CAUSALITY_LEAK"


def test_holdout_seal_refuses_2025_plus_data(tmp_path: Path) -> None:
    dates = pd.date_range("2024-11-01", periods=100, freq="D", tz="UTC")
    rows = []
    for sym in ("BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"):
        for d in dates:
            rows.append(
                {
                    "symbol": sym,
                    "day_utc": d,
                    "open": 100.0,
                    "high": 102.0,
                    "low": 98.0,
                    "close": 100.0,
                    "quote_volume": 50_000_000.0,
                    "fund": 0.0001,
                    "delisted": False,
                }
            )
    panel = prepare_matrix_panel(pd.DataFrame(rows), top_n=4, min_hist_days=10, min_vol30_usd=1_000_000.0)
    spec = rv.HypothesisSpec(
        id="V3-SEAL",
        name="Seal test",
        family="seal_test",
        counterparty="test",
        mechanism="test",
    )
    with pytest.raises(ValueError, match="HOLD-OUT VIOLATION"):
        rv.verify_candidate_weights(spec, lambda p: p["close"] * 0.0, panel, ledger_path=tmp_path / "l.jsonl")


def test_causal_inverse_vol_combiner_has_zero_lookahead() -> None:
    rng = np.random.default_rng(99)
    idx = pd.date_range("2022-01-01", periods=200, freq="D", tz="UTC")
    r1 = pd.Series(rng.normal(0.001, 0.01, size=200), index=idx)
    r2 = pd.Series(rng.normal(0.001, 0.02, size=200), index=idx)

    full = rv.combine_fixed_inverse_vol(r1, r2)
    cut = idx[120]
    trunc = rv.combine_fixed_inverse_vol(r1.loc[:cut], r2.loc[:cut])
    assert float((full.loc[:cut] - trunc).abs().max()) <= 1e-12


def test_seeded_research_ledger_loads_cleanly() -> None:
    entries = rv.load_ledger(rv.DEFAULT_LEDGER_PATH)
    assert len(entries) >= 10
    dead = rv.dead_end_families(entries)
    assert "retail_chart_patterns" in dead
    assert "single_coin_raw_cnn" in dead
    assert "ungated_3b_llm" in dead
    trials = rv.cumulative_trials(entries)
    assert trials["total_all_time"] >= 100
    assert trials["v3_sleeve_trials"] >= 0


def test_gate1_catches_precomputed_next_ret_peek(tmp_path: Path) -> None:
    """Correction-becomes-check: peeking at precomputed panel['next_ret'] MUST fail Gate 1."""
    panel = _make_synthetic_perp_panel(n_days=260, n_syms=10)
    res = rv.check_causality_truncation(
        lambda p: np.sign(p["next_ret"]).fillna(0.0) * 0.05,
        panel,
        cutoffs=("2022-05-01", "2022-07-01"),
    )
    assert res["pass"] is False
    assert res["max_abs_diff"] > rv.CAUSALITY_TOL
