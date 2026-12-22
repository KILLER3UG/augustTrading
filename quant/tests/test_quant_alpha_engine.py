"""Strict unit & lookahead-invariance tests for K2-CSMF-v1 (`scripts/quant_alpha_engine.py`)."""
from __future__ import annotations

import json
import numpy as np
import pandas as pd
import pytest

from quant.quant_alpha_engine import (
    CAP_COIN_SHARE,
    DELIST_PENALTY,
    ENGINE_VERSION,
    GROSS_LEV,
    VOL_TARGET_MAX_LEV,
    VOL_TARGET_MIN_LEV,
    build_snapshot_from_raw,
    compute_calibrated_prob_ev,
    compute_csmf_panel,
    prepare_matrix_panel,
    run_backtest,
    summarize_backtest,
)


def _make_synthetic_raw(n_syms: int = 35, n_days: int = 120, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    days = pd.date_range("2023-01-01", periods=n_days, freq="1D", tz="UTC")
    rows = []
    btc_r = rng.normal(0.0005, 0.025, size=n_days)
    for i in range(n_syms):
        sym = "BTCUSDT" if i == 0 else f"COIN{i:02d}USDT"
        beta = 1.0 if i == 0 else rng.uniform(0.6, 1.6)
        idio = rng.normal(0.0, 0.035, size=n_days)
        r = btc_r if i == 0 else beta * btc_r + idio
        px = 100.0 * np.exp(np.cumsum(r))
        high = px * (1.0 + rng.uniform(0.005, 0.03, size=n_days))
        low = px * (1.0 - rng.uniform(0.005, 0.03, size=n_days))
        open_ = np.roll(px, 1)
        open_[0] = px[0]
        qvol = rng.uniform(1e7, 5e8, size=n_days) * (1.0 + (i < 10))
        fund = rng.normal(0.0003, 0.0008, size=n_days)
        for t in range(n_days):
            rows.append(
                {
                    "symbol": sym,
                    "day_utc": days[t],
                    "open": float(open_[t]),
                    "high": float(high[t]),
                    "low": float(low[t]),
                    "close": float(px[t]),
                    "quote_volume": float(qvol[t]),
                    "fund": float(fund[t]),
                    "delisted": False,
                }
            )
    return pd.DataFrame(rows)


def test_strict_causal_truncation_invariance():
    """Truncating the input dataset at day T must yield bit-for-bit identical signals/weights at <= T."""
    raw_full = _make_synthetic_raw(n_syms=35, n_days=120, seed=42)
    cut_day = pd.Timestamp("2023-03-20", tz="UTC")
    raw_trunc = raw_full[raw_full["day_utc"] <= cut_day].copy()

    p_full = prepare_matrix_panel(raw_full)
    c_full = compute_csmf_panel(p_full)

    p_trunc = prepare_matrix_panel(raw_trunc)
    c_trunc = compute_csmf_panel(p_trunc)

    common_idx = c_trunc["weights"].index
    for key in ("score", "pct", "z_carry", "z_trend", "z_skew", "weights_1x", "weights"):
        a = c_full[key].loc[common_idx].fillna(0.0).to_numpy()
        b = c_trunc[key].loc[common_idx].fillna(0.0).to_numpy()
        np.testing.assert_allclose(a, b, atol=1e-12, err_msg=f"Lookahead mismatch in {key}!")
    np.testing.assert_allclose(
        c_full["vol_target_scale"].loc[common_idx].to_numpy(),
        c_trunc["vol_target_scale"].loc[common_idx].to_numpy(),
        atol=1e-12,
        err_msg="Lookahead mismatch in vol_target_scale!",
    )
    np.testing.assert_array_equal(
        c_full["state"].loc[common_idx].to_numpy(),
        c_trunc["state"].loc[common_idx].to_numpy(),
    )


def test_dollar_neutrality_and_caps():
    raw = _make_synthetic_raw(n_syms=35, n_days=100, seed=11)
    p = prepare_matrix_panel(raw)
    c = compute_csmf_panel(p)
    w = c["weights"]
    w1 = c["weights_1x"]
    vt = c["vol_target_scale"]
    active = w1.abs().sum(axis=1) > 1e-9
    assert int(active.sum()) > 40
    # Dollar neutral on every active day (both pre-VT and post-VT)
    np.testing.assert_allclose(w1.loc[active].sum(axis=1).to_numpy(), 0.0, atol=1e-10)
    np.testing.assert_allclose(w.loc[active].sum(axis=1).to_numpy(), 0.0, atol=1e-10)
    # Pre-VT gross leverage == GROSS_LEV; post-VT gross leverage == GROSS_LEV * vol_target_scale inside bounds
    np.testing.assert_allclose(w1.loc[active].abs().sum(axis=1).to_numpy(), GROSS_LEV, atol=1e-10)
    np.testing.assert_allclose(w.loc[active].abs().sum(axis=1).to_numpy(), GROSS_LEV * vt.loc[active].to_numpy(), atol=1e-10)
    assert float(vt.min()) >= VOL_TARGET_MIN_LEV - 1e-12
    assert float(vt.max()) <= VOL_TARGET_MAX_LEV + 1e-12
    # Single-coin concentration bound on 1x weights (bounded by 1/MIN_SIDE = 1/3 of leg = 0.1667 even after single-pass clip renorm)
    assert float(w1.loc[active].abs().max().max()) <= (GROSS_LEV / 2.0) * (1.0 / 3.0) + 1e-9


def test_funding_sign_and_delist_penalty():
    """Positive funding must charge longs and pay shorts; delisting must charge DELIST_PENALTY."""
    days = pd.date_range("2024-01-01", periods=5, freq="1D", tz="UTC")
    rows = []
    for sym, delist_flag in [("AAAUSDT", False), ("BBBUSDT", True)]:
        n_d = 5 if not delist_flag else 3  # BBBUSDT delists on day index 2 (2024-01-03)
        for t in range(n_d):
            rows.append(
                {
                    "symbol": sym,
                    "day_utc": days[t],
                    "open": 100.0,
                    "high": 101.0,
                    "low": 99.0,
                    "close": 100.0,  # zero price return to isolate funding + delist
                    "quote_volume": 1e8,
                    "fund": 0.01,  # +1% funding on every day
                    "delisted": delist_flag,
                }
            )
    raw = pd.DataFrame(rows)
    panel = prepare_matrix_panel(raw, top_n=10, min_hist_days=1, min_vol30_usd=0.0, delist_cutoff_days_before_end=1)

    # Hold +0.5 AAAUSDT, -0.5 BBBUSDT on day 1 (2024-01-02) -> holds into day 2 (2024-01-03, BBB's last delist bar)
    w = pd.DataFrame(0.0, index=panel["close"].index, columns=panel["close"].columns)
    w.loc[days[1], "AAAUSDT"] = 0.5
    w.loc[days[1], "BBBUSDT"] = -0.5

    bt = run_backtest(w, panel, start_date=days[1], end_date=days[1], fee_bps_rt=0.0)
    # Long 0.5 pays +0.01 (-0.005), Short 0.5 receives +0.01 (+0.005) -> net fund = 0
    assert bt["fund"].iloc[0] == pytest.approx(0.0, abs=1e-12)
    # BBBUSDT is on its delist last bar on day[2] -> penalty = -0.5 * DELIST_PENALTY
    assert bt["delist"].iloc[0] == pytest.approx(-0.5 * DELIST_PENALTY, abs=1e-12)

    # Also verify pure long pays positive funding
    w_long = pd.DataFrame(0.0, index=panel["close"].index, columns=panel["close"].columns)
    w_long.loc[days[0], "AAAUSDT"] = 1.0
    bt_l = run_backtest(w_long, panel, start_date=days[0], end_date=days[0], fee_bps_rt=0.0)
    assert bt_l["fund"].iloc[0] == pytest.approx(-0.01, abs=1e-12)


def test_snapshot_builder_schema_and_json_serializable():
    raw = _make_synthetic_raw(n_syms=35, n_days=90, seed=99)
    snap = build_snapshot_from_raw(raw)
    assert snap["engine"] == ENGINE_VERSION == "K2-CSMF-v2"
    assert snap["universe_size"] == 30
    assert VOL_TARGET_MIN_LEV <= snap["vol_target_scale"] <= VOL_TARGET_MAX_LEV
    assert abs(snap["net_exposure"]) < 1e-4
    assert snap["active_longs_count"] >= 3
    assert snap["active_shorts_count"] >= 3
    assert len(snap["recommended_neutral_pairs"]) >= 3
    # Every active candidate has reference_bracket, recommended_hedge, and calibrated probability_ev
    for item in snap["top_longs"] + snap["top_shorts"]:
        assert item["reference_bracket"] is not None
        assert "recommended_hedge" in item
        assert "probability_ev" in item
        pev = item["probability_ev"]
        assert 35.0 <= pev["p_win_7d_pct"] <= 65.0
        assert pev["ev_verdict"] in ("POSITIVE_EV", "ZERO_OR_NEGATIVE_EV_PASS")
    # Must serialize cleanly to JSON
    encoded = json.dumps(snap)
    assert len(encoded) > 500


def test_calibrated_prob_ev_monotonic_with_carry_and_trend():
    hi = compute_calibrated_prob_ev(0.8, carry_z=0.9, trend_z=0.8, skew_z=0.0, direction="LONG")
    lo = compute_calibrated_prob_ev(0.1, carry_z=-0.8, trend_z=-0.5, skew_z=0.5, direction="LONG")
    assert hi["p_win_7d_pct"] > lo["p_win_7d_pct"]
    assert hi["ev_7d_net_pct"] > 0.0
    assert hi["ev_verdict"] == "POSITIVE_EV"
    assert hi["quarter_kelly_pct"] > 0.0
    assert lo["ev_verdict"] == "ZERO_OR_NEGATIVE_EV_PASS"
    assert lo["quarter_kelly_pct"] == 0.0
