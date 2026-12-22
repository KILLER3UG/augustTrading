"""Unit tests for Quant Engine v3 Sleeves (1e-12 causality, neutrality, and basis accounting)."""
from __future__ import annotations

import numpy as np
import pandas as pd

from quant import quant_v3_sleeves as qv3
from quant.quant_alpha_engine import prepare_matrix_panel
from quant.rsi_verifier import check_causality_truncation


def _make_synth_perp_and_spot(n_days: int = 240, n_syms: int = 10, seed: int = 123):
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2022-01-01", periods=n_days, freq="D", tz="UTC")
    perp_rows = []
    spot_map = {}
    btc_ret = rng.normal(0.0005, 0.025, size=n_days)

    for i in range(n_syms):
        sym = "BTCUSDT" if i == 0 else f"SYM{i:02d}USDT"
        rets = btc_ret if i == 0 else (0.75 * btc_ret + rng.normal(0.0, 0.025, size=n_days))
        close = 100.0 * np.cumprod(1.0 + np.clip(rets, -0.25, 0.25))
        # Spot tracks perp with small mean-reverting basis +/- 15 bps
        basis = rng.normal(0.0005, 0.001, size=n_days)
        spot_close = close / (1.0 + basis)
        spot_map[sym] = spot_close
        # Positive funding on half the symbols, alternating regimes
        fund_bias = 0.0006 if (i % 2 == 0) else -0.0002
        fund = rng.normal(fund_bias, 0.0002, size=n_days)
        for t in range(n_days):
            c = float(close[t])
            perp_rows.append(
                {
                    "symbol": sym,
                    "day_utc": dates[t],
                    "open": c * 0.995,
                    "high": c * 1.02,
                    "low": c * 0.98,
                    "close": c,
                    "quote_volume": 40_000_000.0 + i * 2_000_000.0,
                    "fund": float(fund[t]),
                    "delisted": False,
                }
            )
    panel = prepare_matrix_panel(pd.DataFrame(perp_rows), top_n=8, min_hist_days=35, min_vol30_usd=5_000_000.0)
    spot_df = pd.DataFrame(spot_map, index=dates)
    return panel, spot_df


def test_deadband_preserves_causality_and_neutrality() -> None:
    panel, _ = _make_synth_perp_and_spot()
    causality = check_causality_truncation(
        lambda p: qv3.compute_csmf_deadband_weights(p, deadband=0.025),
        panel,
        cutoffs=("2022-05-01", "2022-07-01"),
    )
    assert causality["pass"] is True
    assert causality["max_abs_diff"] <= 1e-12

    w = qv3.compute_csmf_deadband_weights(panel, deadband=0.025)
    assert float(w.sum(axis=1).abs().max()) <= 0.02 + 1e-9


def test_vol_tsmom_is_strictly_causal() -> None:
    panel, _ = _make_synth_perp_and_spot()
    causality = check_causality_truncation(
        lambda p: qv3.compute_vol_tsmom_weights(p),
        panel,
        cutoffs=("2022-05-01", "2022-07-01"),
    )
    assert causality["pass"] is True
    assert causality["max_abs_diff"] <= 1e-12


def test_spot_perp_carry_causality_and_exact_basis_accounting() -> None:
    panel, spot_df = _make_synth_perp_and_spot()
    w_full = qv3.compute_spot_perp_weights(panel, spot_df)

    # Causality truncation check
    cut = pd.Timestamp("2022-06-01", tz="UTC")
    sub_p = {k: (v.loc[v.index <= cut].copy() if isinstance(v, pd.DataFrame) else v) for k, v in panel.items()}
    w_trunc = qv3.compute_spot_perp_weights(sub_p, spot_df.loc[:cut].copy())
    w_ref = w_full.loc[:cut].reindex(index=w_trunc.index, columns=w_trunc.columns).fillna(0.0)
    assert float((w_trunc - w_ref).abs().to_numpy().max()) <= 1e-12

    # Backtest runs cleanly, collects positive funding, stays strictly delta-neutral (net_exp == 0)
    bt = qv3.run_spot_perp_backtest(w_full, panel, spot_df, "2022-01-01", "2022-08-28", fee_bps_rt_per_leg=14.0)
    assert float(bt["net_exp"].abs().max()) == 0.0
    assert float(bt["fund"].sum()) > 0.0
    assert float(bt["fee"].sum()) <= 0.0


def test_align_point_in_time_series_handles_ms_and_ns_datetime_indexes() -> None:
    """Correction-becomes-check: datetime64[ms, UTC] must align identically to datetime64[ns, UTC]."""
    days_ns = pd.date_range("2024-01-01", periods=5, freq="D", tz="UTC")
    days_ms = days_ns.as_unit("ms")
    macro = pd.DataFrame(
        {
            "available_ts_ms": [
                int(pd.Timestamp("2024-01-01 22:00:00", tz="UTC").timestamp() * 1000),
                int(pd.Timestamp("2024-01-03 22:00:00", tz="UTC").timestamp() * 1000),
            ],
            "vix": [18.5, 29.0],
        }
    )
    s_ns = qv3._align_point_in_time_series(macro, "vix", days_ns)
    s_ms = qv3._align_point_in_time_series(macro, "vix", days_ms)
    assert s_ms.notna().all()
    assert list(s_ms.values) == [18.5, 18.5, 29.0, 29.0, 29.0]
    assert list(s_ns.values) == list(s_ms.values)
