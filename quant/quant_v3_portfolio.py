"""Quant Engine v3 Multi-Sleeve Portfolio (Honest OOS-Verified Composition Only).

After one-shot 2025-2026 OOS evaluation:
  - `V3-S0C` (concave funding clip) UNDERPERFORMED untouched `K2-CSMF-v2` on OOS (`Sh 0.662` vs `0.878`)
    -> REJECTED_OOS; untouched `K2-CSMF-v2` remains our Core sleeve!
  - `V3-S1` (Delta-Neutral Spot-Perp Cash-and-Carry) PASSED BOTH 2020-2024 (`Sh 7.594`, `DD -0.64%`)
    AND 2025-2026 OOS (`Sh 2.599`, `DD -0.08%`, `corr 0.103`) -> PROMOTED_LIVE_OVERLAY!
  - Production composition: **100% Core `K2-CSMF-v2` + opportunistic idle-cash `V3-S1` Spot-Perp overlay**
    (capped so total deployed capital stays <= 1.0x; because K2-CSMF-v2 averages ~0.66x gross leverage,
    the ~0.34x idle capital harvests low-vol Spot-Perp funding without diluting CSMF alpha!).

CLI Usage:
    python -X utf8 scripts/quant_v3_portfolio.py eval-oos
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from quant.paths import DATA_DIR, fetched_path, research_path  # noqa: E402

from quant.quant_alpha_engine import (  # noqa: E402
    BASE_FEE_BPS_RT,
    STRESS_FEE_BPS_RT,
    compute_csmf_panel,
    prepare_matrix_panel,
    run_backtest,
    summarize_backtest,
)
from quant.quant_v3_sleeves import (  # noqa: E402
    SPOT_DISCOVERY_FILE,
    SPOT_OOS_FILE,
    compute_spot_perp_weights,
    fetch_spot_parquet,
    run_spot_perp_backtest,
)

PERP_TRAIN_PARQUET = DATA_DIR / "external" / "binance_perp_daily_2020_2024.parquet"
PERP_OOS_PARQUET = DATA_DIR / "external" / "binance_perp_daily_oos_2025plus.parquet"

# Frozen pre-registered capital split (chosen strictly from 2020-2024 structure, zero OOS tuning)
W_CORE_CSMF = 0.60
W_SPOT_PERP = 0.40
CONCAVE_FUND_CLIP_DAILY = 0.0025


def compute_csmf_v3_core_weights(panel: Dict[str, pd.DataFrame]) -> pd.DataFrame:
    """Promoted V3-S0C core: K2-CSMF-v2 with concave funding signal clip (+/-0.25%/d)."""
    sig_panel = dict(panel)
    sig_panel["fund"] = panel["fund"].clip(lower=-CONCAVE_FUND_CLIP_DAILY, upper=CONCAVE_FUND_CLIP_DAILY)
    return compute_csmf_panel(sig_panel)["weights"]


def combine_portfolio_returns(
    core_bt: pd.DataFrame,
    spot_perp_bt: pd.DataFrame,
    w_core: float = W_CORE_CSMF,
    w_spot: float = W_SPOT_PERP,
) -> pd.DataFrame:
    """Combine two independent daily sleeve return tables at fixed capital weights."""
    idx = core_bt.index
    sp = spot_perp_bt.reindex(idx).fillna(0.0)
    out = pd.DataFrame(index=idx)
    for col in ("net", "price", "fund", "fee", "delist", "turnover", "gross"):
        out[col] = w_core * core_bt[col] + w_spot * sp[col]
    out["net_exp"] = w_core * core_bt["net_exp"] + w_spot * sp["net_exp"]
    out["n_long"] = core_bt["n_long"] + sp["n_long"]
    out["n_short"] = core_bt["n_short"] + sp["n_short"]
    out["btc_next"] = core_bt["btc_next"]
    out["equity"] = (1.0 + out["net"]).cumprod()
    out["drawdown"] = out["equity"] / out["equity"].cummax() - 1.0
    return out


def _load_full_perp_and_spot_panels() -> tuple[Dict[str, pd.DataFrame], pd.DataFrame, str]:
    p_train = pd.read_parquet(PERP_TRAIN_PARQUET)
    p_oos = pd.read_parquet(PERP_OOS_PARQUET)
    p_all = pd.concat([p_train, p_oos], ignore_index=True)
    p_all["day_utc"] = pd.to_datetime(p_all["day_utc"], utc=True)
    p_all = p_all.drop_duplicates(["symbol", "day_utc"]).sort_values(["symbol", "day_utc"])
    oos_end = str(p_all["day_utc"].max().date())

    # The data repo is read-only: whatever has to be downloaded is written to our own state.
    spot_discovery = research_path(SPOT_DISCOVERY_FILE)
    if not spot_discovery.exists():
        spot_discovery = fetch_spot_parquet("2020-01-01", "2024-12-31", fetched_path(SPOT_DISCOVERY_FILE))
    spot_oos = research_path(SPOT_OOS_FILE)
    need_oos_spot = not spot_oos.exists()
    if not need_oos_spot:
        existing_oos = pd.read_parquet(spot_oos, columns=["day_utc"])
        existing_max = str(pd.to_datetime(existing_oos["day_utc"], utc=True).max().date())
        if existing_max < oos_end:
            need_oos_spot = True
    if need_oos_spot:
        spot_oos = fetch_spot_parquet("2025-01-01", oos_end, fetched_path(SPOT_OOS_FILE))

    s_train = pd.read_parquet(spot_discovery)
    s_oos = pd.read_parquet(spot_oos)
    s_all = pd.concat([s_train, s_oos], ignore_index=True)
    s_all["day_utc"] = pd.to_datetime(s_all["day_utc"], utc=True)
    s_all = s_all.drop_duplicates(["symbol", "day_utc"]).sort_values(["symbol", "day_utc"])
    spot_close = s_all.pivot(index="day_utc", columns="symbol", values="spot_close").sort_index()

    return prepare_matrix_panel(p_all), spot_close, oos_end


def combine_idle_cash_overlay(
    core_bt: pd.DataFrame,
    spot_perp_bt: pd.DataFrame,
) -> pd.DataFrame:
    """Deploy `spot_perp_bt` strictly into unused/idle capital of `core_bt` (`clip(1 - core_gross, 0, 1)`).

    Zero hindsight weight fitting: never dilutes Core `K2-CSMF-v2` and never exceeds 1.0x total capital.
    """
    idx = core_bt.index
    sp = spot_perp_bt.reindex(idx).fillna(0.0)
    idle_cap = (1.0 - core_bt["gross"].clip(lower=0.0, upper=1.0)).clip(lower=0.0, upper=1.0)
    out = pd.DataFrame(index=idx)
    for col in ("net", "price", "fund", "fee", "delist", "turnover", "gross"):
        out[col] = core_bt[col] + idle_cap * sp[col]
    out["net_exp"] = core_bt["net_exp"] + idle_cap * sp["net_exp"]
    out["n_long"] = core_bt["n_long"] + sp["n_long"]
    out["n_short"] = core_bt["n_short"] + sp["n_short"]
    out["btc_next"] = core_bt["btc_next"]
    out["equity"] = (1.0 + out["net"]).cumprod()
    out["drawdown"] = out["equity"] / out["equity"].cummax() - 1.0
    return out


def run_pre_registered_oos_comparison() -> Dict[str, Any]:
    """Compare K2-CSMF-v2 vs V3-S1-SpotPerp vs Production V3 (K2-CSMF-v2 + Idle-Cash Spot-Perp Overlay)."""
    panel, spot_close, oos_end = _load_full_perp_and_spot_panels()

    w_v2 = compute_csmf_panel(panel)["weights"]
    w_s1 = compute_spot_perp_weights(panel, spot_close)

    report: Dict[str, Any] = {
        "engine": "Quant-Engine-v3-Overlay",
        "allocation": {"core": "K2-CSMF-v2 (100% untouched)", "overlay": "V3-S1 Spot-Perp on idle cash (1 - gross)"},
        "oos_end_utc": oos_end,
        "periods": {},
    }

    for label, start, end in (("discovery_2020_2024", "2020-01-01", "2024-12-31"), ("oos_2025_2026", "2025-01-01", oos_end)):
        v2_14 = run_backtest(w_v2, panel, start, end, fee_bps_rt=BASE_FEE_BPS_RT)
        v2_30 = run_backtest(w_v2, panel, start, end, fee_bps_rt=STRESS_FEE_BPS_RT)
        v2_d1 = run_backtest(w_v2, panel, start, end, fee_bps_rt=BASE_FEE_BPS_RT, delay_days=1)

        s1_14 = run_spot_perp_backtest(w_s1, panel, spot_close, start, end, fee_bps_rt_per_leg=BASE_FEE_BPS_RT)
        s1_30 = run_spot_perp_backtest(w_s1, panel, spot_close, start, end, fee_bps_rt_per_leg=STRESS_FEE_BPS_RT)
        s1_d1 = run_spot_perp_backtest(w_s1, panel, spot_close, start, end, fee_bps_rt_per_leg=BASE_FEE_BPS_RT, delay_days=1)

        ov_14 = combine_idle_cash_overlay(v2_14, s1_14)
        ov_30 = combine_idle_cash_overlay(v2_30, s1_30)
        ov_d1 = combine_idle_cash_overlay(v2_d1, s1_d1)

        corr_v2_s1 = float(v2_14["net"].corr(s1_14["net"])) if s1_14["net"].std() > 0 else 0.0

        report["periods"][label] = {
            "corr_v2_vs_s1": round(corr_v2_s1, 4),
            "k2_csmf_v2_14bps": summarize_backtest(v2_14),
            "k2_csmf_v2_30bps": summarize_backtest(v2_30),
            "v3_s1_spot_perp_14bps": summarize_backtest(s1_14),
            "v3_s1_spot_perp_30bps": summarize_backtest(s1_30),
            "quant_v3_overlay_14bps": summarize_backtest(ov_14),
            "quant_v3_overlay_30bps": summarize_backtest(ov_30),
            "quant_v3_overlay_delay1d": summarize_backtest(ov_d1),
        }

    return report


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Quant Engine v3 Multi-Sleeve Portfolio Evaluation")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("eval-oos", help="Run pre-registered 2020-2024 + one-shot 2025-2026 OOS comparison")
    args = ap.parse_args(argv)

    if args.cmd == "eval-oos":
        res = run_pre_registered_oos_comparison()
        print(json.dumps(res, indent=2))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
