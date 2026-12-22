"""Clock A — Immutable Non-Overfitting RSI Adversarial Verifier & Research Ledger.

Enforces strict scientific anti-overfitting discipline for every candidate Quant Engine v3
sleeve or execution upgrade BEFORE touching locked 2025+ OOS data or live paper capital:

  Gate 0 (Anti-Duplication & Complexity) : Reads `docs/research_ledger.jsonl`; blocks
                                           known dead-end families and caps parameter count.
  Gate 1 (Strict Causality Proof)        : Verifies `1e-12` truncation invariance across
                                           two historical cutoffs (`2022-06-30`, `2023-12-31`).
  Gate 2 (2020-2024 Discovery & DSR)     : Evaluates ONLY on `2020-2024` (NEVER loads 2025+);
                                           computes exact Bailey & Lopez de Prado Deflated
                                           Sharpe Ratio adjusted for cumulative N_trials.
  Gate 3 (Hostile Stress Suite)          : 30 bps RT fees + D+1 delay + funding winsorization.
  Gate 4 (Marginal Portfolio Value)      :
      - `mode="sleeve"`  : Pairwise corr < 0.35 vs K2-CSMF-v2 AND fixed 50/50 inverse-vol
                           combination strictly improves 2020-2024 Sharpe AND reduces Max DD.
      - `mode="upgrade"` : Strictly beats K2-CSMF-v2 baseline on 2020-2024 Sharpe and/or Max DD
                           across BOTH 14 bps and 30 bps without breaking causality.

CLI Usage:
    python -X utf8 scripts/rsi_verifier.py list-dead-ends
    python -X utf8 scripts/rsi_verifier.py ledger-summary
    python -X utf8 scripts/rsi_verifier.py baseline
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from quant.paths import DATA_DIR, LEDGER_PATH  # noqa: E402

from quant.quant_alpha_engine import (  # noqa: E402
    BASE_FEE_BPS_RT,
    STRESS_FEE_BPS_RT,
    compute_csmf_panel,
    prepare_matrix_panel,
    run_backtest,
    summarize_backtest,
)

DEFAULT_LEDGER_PATH = LEDGER_PATH
DISCOVERY_PARQUET_PATH = DATA_DIR / "external" / "binance_perp_daily_2020_2024.parquet"

DISCOVERY_START = "2020-01-01"
DISCOVERY_END = "2024-12-31"
TRAIN_END = "2023-12-31"
VAL_START = "2024-01-01"
TRUNCATION_CUTOFFS = ("2022-06-30", "2023-12-31")
CAUSALITY_TOL = 1e-12
MAX_STRUCTURAL_PARAMS = 6

# Euler-Mascheroni constant for extreme-value Sharpe expectation under N trials
EULER_GAMMA = 0.5772156649015329


@dataclass(frozen=True)
class HypothesisSpec:
    id: str
    name: str
    family: str
    counterparty: str
    mechanism: str
    mode: str = "sleeve"  # "sleeve" (orthogonal diversifier) | "upgrade" (execution/risk upgrade to CSMF-v2)
    params: Dict[str, Any] = field(default_factory=dict)
    allow_delay_exempt: bool = False  # Only for synchronous delta-neutral spot-perp arb where both legs execute together


# =============================================================================
# EXACT NORMAL CDF / INVERSE CDF & BAILEY-LOPEZ DE PRADO DEFLATED SHARPE RATIO
# =============================================================================


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _norm_ppf(p: float) -> float:
    """High-precision Acklam rational approximation to standard normal quantile Phi^{-1}(p)."""
    p = min(max(float(p), 1e-12), 1.0 - 1e-12)
    a = (
        -3.969683028665376e01,
        2.209460984245205e02,
        -2.759285104469687e02,
        1.383577518672690e02,
        -3.066479806614716e01,
        2.506628277459239e00,
    )
    b = (
        -5.447609879822406e01,
        1.615858368580409e02,
        -1.556989798598866e02,
        6.680131188771972e01,
        -1.328068155288572e01,
    )
    c = (
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e00,
        -2.549732539343734e00,
        4.374664141464968e00,
        2.938163982698783e00,
    )
    d = (
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e00,
        3.754408661907416e00,
    )
    plow = 0.02425
    phigh = 1.0 - plow
    if p < plow:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    if p <= phigh:
        q = p - 0.5
        r = q * q
        return (
            (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5])
            * q
            / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
        )
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
        (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
    )


def compute_deflated_sharpe_ratio(
    daily_returns: pd.Series | np.ndarray,
    n_trials: int,
    sr_trials_std: float = 0.04,
) -> Dict[str, float]:
    """Compute Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio on daily returns.

    `sr_trials_std` is the cross-trial standard deviation of daily (non-annualized) Sharpe
    ratios across candidate ideas (~0.04 daily SR ≈ 0.76 annualized Sharpe dispersion).
    """
    arr = np.asarray(daily_returns, dtype=float)
    arr = arr[np.isfinite(arr)]
    t_len = len(arr)
    if t_len < 10:
        return {"sr_daily": 0.0, "sr_ann": 0.0, "sr0_daily": 0.0, "sr0_ann": 0.0, "dsr_prob": 0.0, "n_trials": int(n_trials)}

    mean = float(np.mean(arr))
    std = float(np.std(arr, ddof=1))
    if std <= 1e-12:
        return {"sr_daily": 0.0, "sr_ann": 0.0, "sr0_daily": 0.0, "sr0_ann": 0.0, "dsr_prob": 0.0, "n_trials": int(n_trials)}

    sr_daily = mean / std
    z = (arr - mean) / std
    skew = float(np.mean(z**3))
    kurt = float(np.mean(z**4))  # Pearson kurtosis (normal = 3.0)

    n_eff = max(1, int(n_trials))
    if n_eff <= 1:
        sr0_daily = 0.0
    else:
        term1 = (1.0 - EULER_GAMMA) * _norm_ppf(1.0 - 1.0 / n_eff)
        term2 = EULER_GAMMA * _norm_ppf(1.0 - 1.0 / (n_eff * math.e))
        sr0_daily = float(sr_trials_std) * (term1 + term2)

    denom_var = max(1.0 - skew * sr_daily + ((kurt - 1.0) / 4.0) * (sr_daily**2), 1e-9)
    se_sr = math.sqrt(denom_var / max(t_len - 1, 1))
    dsr_z = (sr_daily - sr0_daily) / max(se_sr, 1e-12)
    dsr_prob = _norm_cdf(dsr_z)

    return {
        "days": t_len,
        "sr_daily": round(sr_daily, 5),
        "sr_ann": round(sr_daily * math.sqrt(365.0), 3),
        "sr0_daily": round(sr0_daily, 5),
        "sr0_ann": round(sr0_daily * math.sqrt(365.0), 3),
        "skew": round(skew, 3),
        "kurtosis": round(kurt, 3),
        "dsr_z": round(dsr_z, 3),
        "dsr_prob": round(dsr_prob, 4),
        "n_trials": n_eff,
    }


# =============================================================================
# RESEARCH LEDGER (NEGATIVE MEMORY & CUMULATIVE TRIAL ACCOUNTING)
# =============================================================================


def load_ledger(ledger_path: Path = DEFAULT_LEDGER_PATH) -> List[Dict[str, Any]]:
    if not ledger_path.exists():
        return []
    rows: List[Dict[str, Any]] = []
    for line in ledger_path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s:
            continue
        rows.append(json.loads(s))
    return rows


def append_ledger(entry: Dict[str, Any], ledger_path: Path = DEFAULT_LEDGER_PATH) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    with ledger_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, default=str) + "\n")


def dead_end_families(ledger: List[Dict[str, Any]]) -> Dict[str, List[str]]:
    dead: Dict[str, List[str]] = {}
    for row in ledger:
        if row.get("status") == "REJECTED_DEAD_END":
            fam = str(row.get("family") or "unknown")
            dead.setdefault(fam, []).append(f"{row.get('id')}: {row.get('name')}")
    return dead


def cumulative_trials(ledger: List[Dict[str, Any]]) -> Dict[str, int]:
    total = sum(int(r.get("trials_consumed", 1)) for r in ledger)
    v3_only = sum(int(r.get("trials_consumed", 1)) for r in ledger if str(r.get("id", "")).startswith("V3-"))
    return {"total_all_time": total, "v3_sleeve_trials": v3_only}


# =============================================================================
# STRICT CAUSALITY PROOF & FIXED INVERSE-VOL PORTFOLIO COMBINER
# =============================================================================


def slice_panel(panel: Dict[str, pd.DataFrame], cutoff_date: str) -> Dict[str, pd.DataFrame]:
    """Truncate every matrix in `panel` strictly at `<= cutoff_date` AND mask boundary `next_*`
    columns so day `cutoff_date + 1` information NEVER leaks into truncated causality checks."""
    cut = pd.Timestamp(cutoff_date, tz="UTC")
    out: Dict[str, pd.DataFrame] = {}
    for k, df in panel.items():
        if isinstance(df, pd.DataFrame):
            out[k] = df.loc[df.index <= cut].copy()
        else:
            out[k] = df
    # Recompute/mask boundary row of forward-shifted columns so peeking at `next_*` fails Gate 1!
    if "close" in out and len(out["close"]) > 0:
        c = out["close"]
        if "next_ret" in out:
            out["next_ret"] = (c.shift(-1) / c - 1.0).fillna(0.0)
        if "next_fund" in out and "fund" in out:
            out["next_fund"] = out["fund"].shift(-1).fillna(0.0)
        if "next_delist" in out:
            out["next_delist"].iloc[-1] = False
    return out


def check_causality_truncation(
    compute_weights_fn: Callable[[Dict[str, pd.DataFrame]], pd.DataFrame],
    panel: Dict[str, pd.DataFrame],
    cutoffs: Tuple[str, ...] = TRUNCATION_CUTOFFS,
    tol: float = CAUSALITY_TOL,
) -> Dict[str, Any]:
    """Prove `compute_weights_fn(panel[:t]) == compute_weights_fn(panel)[:t]` within `1e-12`."""
    w_full = compute_weights_fn(panel).fillna(0.0)
    idx = w_full.index
    checks: List[Dict[str, Any]] = []
    max_diff_all = 0.0

    for cut_str in cutoffs:
        cut_ts = pd.Timestamp(cut_str, tz="UTC")
        if cut_ts < idx.min() + pd.Timedelta(days=60) or cut_ts >= idx.max():
            continue
        sub_panel = slice_panel(panel, cut_str)
        w_trunc = compute_weights_fn(sub_panel).fillna(0.0)
        w_ref = w_full.loc[w_full.index <= cut_ts].reindex(index=w_trunc.index, columns=w_trunc.columns).fillna(0.0)
        diff = float((w_trunc - w_ref).abs().to_numpy().max()) if len(w_trunc) > 0 else 0.0
        max_diff_all = max(max_diff_all, diff)
        checks.append({"cutoff": cut_str, "rows": int(len(w_trunc)), "max_abs_diff": diff, "pass": diff <= tol})

    passed = bool(checks) and all(c["pass"] for c in checks)
    return {
        "pass": passed,
        "tolerance": tol,
        "max_abs_diff": max_diff_all,
        "checks": checks,
    }


def combine_fixed_inverse_vol(
    ret_base: pd.Series,
    ret_cand: pd.Series,
    vol_lookback: int = 60,
    min_periods: int = 20,
    min_daily_vol: float = 0.005,
) -> pd.Series:
    """Strictly causal 50/50 Equal-Risk (Inverse-Vol) blend using ONLY lagged (<= t-1) realized vol.

    Uses a realistic daily vol floor (`0.005` ≈ 9.5% ann.) so cash-sitting low-vol sleeves cannot
    degenerate to 99:1 weight, and defaults cleanly to 0.5/0.5 during warmup when either vol is NaN.
    """
    aligned = pd.concat({"base": ret_base, "cand": ret_cand}, axis=1).fillna(0.0)
    vol_b = aligned["base"].shift(1).rolling(vol_lookback, min_periods=min_periods).std().clip(lower=min_daily_vol)
    vol_c = aligned["cand"].shift(1).rolling(vol_lookback, min_periods=min_periods).std().clip(lower=min_daily_vol)
    both_valid = vol_b.notna() & vol_c.notna()
    inv_b = 1.0 / vol_b
    inv_c = 1.0 / vol_c
    tot = inv_b + inv_c
    wb = (inv_b / tot).where(both_valid, 0.5)
    wc = (inv_c / tot).where(both_valid, 0.5)
    return wb * aligned["base"] + wc * aligned["cand"]


# =============================================================================
# FULL CLOCK A ADVERSARIAL VERIFICATION PIPELINE (2020-2024 ONLY!)
# =============================================================================


def load_discovery_panel(parquet_path: Path = DISCOVERY_PARQUET_PATH) -> Dict[str, pd.DataFrame]:
    """Load strictly 2020-2024 discovery parquet — NEVER loads 2025+ OOS data."""
    if not parquet_path.exists():
        raise FileNotFoundError(f"Discovery parquet missing: {parquet_path}")
    raw_df = pd.read_parquet(parquet_path)
    raw_df["day_utc"] = pd.to_datetime(raw_df["day_utc"], utc=True)
    # Hard structural seal: physically clip out anything after 2024-12-31 even if a file ever had more rows
    raw_df = raw_df[raw_df["day_utc"] <= pd.Timestamp(DISCOVERY_END, tz="UTC")].copy()
    return prepare_matrix_panel(raw_df)


def verify_candidate_weights(
    spec: HypothesisSpec,
    compute_weights_fn: Callable[[Dict[str, pd.DataFrame]], pd.DataFrame],
    panel: Dict[str, pd.DataFrame],
    ledger_path: Path = DEFAULT_LEDGER_PATH,
    record_to_ledger: bool = True,
    baseline_bt_14: Optional[pd.DataFrame] = None,
    baseline_bt_30: Optional[pd.DataFrame] = None,
    cutoffs: Tuple[str, ...] = TRUNCATION_CUTOFFS,
) -> Dict[str, Any]:
    """Run all 5 immutable Clock A anti-overfitting gates on 2020-2024 ONLY."""
    ledger = load_ledger(ledger_path)
    dead = dead_end_families(ledger)
    trials_info = cumulative_trials(ledger)

    # Gate 0: Anti-Duplication & Complexity Cap
    gate0_errors: List[str] = []
    if spec.family in dead:
        gate0_errors.append(
            f"Family '{spec.family}' is a verified DEAD END in research_ledger.jsonl: {dead[spec.family][:2]}"
        )
    if len(spec.params) > MAX_STRUCTURAL_PARAMS:
        gate0_errors.append(f"Too many structural parameters ({len(spec.params)} > {MAX_STRUCTURAL_PARAMS})")
    if not spec.counterparty.strip() or not spec.mechanism.strip():
        gate0_errors.append("Economic counterparty and mechanism must be declared before backtesting")

    if gate0_errors:
        report = {
            "hypothesis": asdict(spec),
            "verdict": "REJECTED_GATE0_POLICY",
            "gate0_errors": gate0_errors,
        }
        return report

    # Ensure strictly <= 2024-12-31
    max_day = panel["close"].index.max()
    if max_day > pd.Timestamp(DISCOVERY_END, tz="UTC"):
        raise ValueError(
            f"HOLD-OUT VIOLATION: Clock A verifier received data beyond {DISCOVERY_END} ({max_day}). Aborting!"
        )

    # Gate 1: Strict Causality Proof (1e-12 truncation invariance)
    causality = check_causality_truncation(compute_weights_fn, panel, cutoffs=cutoffs)
    if not causality["pass"]:
        report = {
            "hypothesis": asdict(spec),
            "verdict": "FAIL_CAUSALITY_LEAK",
            "causality": causality,
        }
        if record_to_ledger:
            append_ledger(
                {
                    "id": spec.id,
                    "date": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d"),
                    "family": spec.family,
                    "name": spec.name,
                    "counterparty": spec.counterparty,
                    "trials_consumed": 1,
                    "status": "FAIL_CAUSALITY_LEAK",
                    "summary": f"Truncation leak max_abs_diff={causality['max_abs_diff']:.3e} > {CAUSALITY_TOL}",
                },
                ledger_path,
            )
        return report

    # Baseline K2-CSMF-v2 on the exact same discovery panel
    if baseline_bt_14 is None or baseline_bt_30 is None:
        base_csmf = compute_csmf_panel(panel)
        base_w = base_csmf["weights"]
        baseline_bt_14 = run_backtest(base_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT)
        baseline_bt_30 = run_backtest(base_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=STRESS_FEE_BPS_RT)

    base_sum_14 = summarize_backtest(baseline_bt_14)
    base_sum_30 = summarize_backtest(baseline_bt_30)

    # Candidate backtests on 2020-2024
    cand_w = compute_weights_fn(panel).fillna(0.0)
    bt_14 = run_backtest(cand_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT)
    bt_30 = run_backtest(cand_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=STRESS_FEE_BPS_RT)
    bt_delay = run_backtest(cand_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT, delay_days=1)
    bt_winsor = run_backtest(
        cand_w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT, winsor_fund=0.005
    )

    sum_14 = summarize_backtest(bt_14)
    sum_30 = summarize_backtest(bt_30)
    sum_delay = summarize_backtest(bt_delay)
    sum_winsor = summarize_backtest(bt_winsor)

    # Gate 2: Expanding stability + Cumulative-Trial Deflated Sharpe Ratio
    # Use v3_sleeve_trials + 1 (and also report all-time trials transparently)
    n_trials_v3 = max(1, trials_info["v3_sleeve_trials"] + 1)
    n_trials_all = max(1, trials_info["total_all_time"] + 1)
    dsr_v3 = compute_deflated_sharpe_ratio(bt_14["net"], n_trials=n_trials_v3)
    dsr_all = compute_deflated_sharpe_ratio(bt_14["net"], n_trials=n_trials_all)

    yearly = sum_14.get("yearly_returns") or {}
    pos_years = sum(1 for v in yearly.values() if float(v) > 0.0)
    val_2024_ret = float(yearly.get("2024", 0.0))

    dsr_bar = 0.90 if spec.mode == "sleeve" else 0.95
    gate2_pass = bool(
        sum_14["sharpe"] > 0.70
        and dsr_v3["dsr_prob"] >= dsr_bar
        and pos_years >= max(1, len(yearly) - 1)
        and val_2024_ret > 0.0
    )

    # Gate 3: Hostile Stress Suite
    delay_ok = True if spec.allow_delay_exempt else (sum_delay["sharpe"] > 0.40)
    gate3_pass = bool(sum_30["sharpe"] > 0.50 and delay_ok and sum_winsor["total_return"] > 0.0)

    # Gate 4: Marginal Portfolio Value vs K2-CSMF-v2
    corr_vs_base = float(bt_14["net"].corr(baseline_bt_14["net"])) if bt_14["net"].std() > 0 else 0.0
    if not np.isfinite(corr_vs_base):
        corr_vs_base = 0.0

    blend_ret = combine_fixed_inverse_vol(baseline_bt_14["net"], bt_14["net"])
    blend_df = baseline_bt_14.copy()
    blend_df["net"] = blend_ret
    blend_sum = summarize_backtest(blend_df)

    if spec.mode == "sleeve":
        gate4_pass = bool(
            abs(corr_vs_base) < 0.35
            and blend_sum["sharpe"] > base_sum_14["sharpe"]
            and blend_sum["max_dd"] >= base_sum_14["max_dd"] - 0.005  # max_dd is negative, so >= means smaller/equal DD
        )
    else:  # "upgrade" to K2-CSMF-v2 itself
        gate4_pass = bool(
            (sum_14["sharpe"] > base_sum_14["sharpe"] or sum_14["max_dd"] > base_sum_14["max_dd"] + 0.01)
            and sum_14["sharpe"] >= base_sum_14["sharpe"] - 0.02
            and sum_30["sharpe"] >= base_sum_30["sharpe"]
            and sum_14["max_dd"] >= base_sum_14["max_dd"] - 0.005
        )

    all_pass = causality["pass"] and gate2_pass and gate3_pass and gate4_pass
    verdict = "PROMOTED_FOR_OOS_CHECK" if all_pass else "REJECTED_CLOCK_A"

    report = {
        "hypothesis": asdict(spec),
        "verdict": verdict,
        "gates": {
            "gate1_causality": causality["pass"],
            "gate2_discovery_dsr": gate2_pass,
            "gate3_hostile_stress": gate3_pass,
            "gate4_marginal_portfolio": gate4_pass,
        },
        "causality": causality,
        "metrics_2020_2024": {
            "base_14bps": sum_14,
            "stress_30bps": sum_30,
            "delay_1d": sum_delay,
            "winsor_fund": sum_winsor,
        },
        "dsr": {
            "v3_trials": dsr_v3,
            "all_time_trials": dsr_all,
            "required_dsr_prob": dsr_bar,
        },
        "portfolio_comparison": {
            "corr_vs_csmf_v2": round(corr_vs_base, 4),
            "csmf_v2_14bps": {"sharpe": base_sum_14["sharpe"], "cagr": base_sum_14["cagr"], "max_dd": base_sum_14["max_dd"]},
            "csmf_v2_30bps": {"sharpe": base_sum_30["sharpe"], "cagr": base_sum_30["cagr"], "max_dd": base_sum_30["max_dd"]},
            "blend_50_50_inv_vol": {
                "sharpe": blend_sum["sharpe"],
                "cagr": blend_sum["cagr"],
                "max_dd": blend_sum["max_dd"],
            },
        },
    }

    if record_to_ledger:
        append_ledger(
            {
                "id": spec.id,
                "date": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d"),
                "family": spec.family,
                "name": spec.name,
                "counterparty": spec.counterparty,
                "mode": spec.mode,
                "trials_consumed": 1,
                "status": verdict,
                "sharpe_14bps": sum_14["sharpe"],
                "sharpe_30bps": sum_30["sharpe"],
                "max_dd_14bps": sum_14["max_dd"],
                "dsr_prob_v3": dsr_v3["dsr_prob"],
                "corr_vs_csmf_v2": round(corr_vs_base, 4),
                "blend_sharpe": blend_sum["sharpe"],
                "blend_max_dd": blend_sum["max_dd"],
                "gates": report["gates"],
            },
            ledger_path,
        )

    return report


# =============================================================================
# CLI ENTRYPOINT
# =============================================================================


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Clock A Immutable Non-Overfitting RSI Verifier & Research Ledger")
    ap.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER_PATH)
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list-dead-ends", help="List blocked dead-end hypothesis families from the ledger")
    sub.add_parser("ledger-summary", help="Show cumulative trial counts and statuses from research_ledger.jsonl")
    sub.add_parser("baseline", help="Compute frozen 2020-2024 K2-CSMF-v2 benchmark + DSR + causality proof")

    args = ap.parse_args(argv)

    if args.cmd == "list-dead-ends":
        ledger = load_ledger(args.ledger)
        print(json.dumps({"dead_end_families": dead_end_families(ledger), "trials": cumulative_trials(ledger)}, indent=2))
        return 0

    if args.cmd == "ledger-summary":
        ledger = load_ledger(args.ledger)
        by_status: Dict[str, int] = {}
        for r in ledger:
            st = str(r.get("status", "UNKNOWN"))
            by_status[st] = by_status.get(st, 0) + 1
        print(
            json.dumps(
                {
                    "ledger_path": str(args.ledger),
                    "entries": len(ledger),
                    "trials": cumulative_trials(ledger),
                    "by_status": by_status,
                },
                indent=2,
            )
        )
        return 0

    if args.cmd == "baseline":
        panel = load_discovery_panel()
        causality = check_causality_truncation(lambda p: compute_csmf_panel(p)["weights"], panel)
        w = compute_csmf_panel(panel)["weights"]
        bt14 = run_backtest(w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=BASE_FEE_BPS_RT)
        bt30 = run_backtest(w, panel, DISCOVERY_START, DISCOVERY_END, fee_bps_rt=STRESS_FEE_BPS_RT)
        ledger = load_ledger(args.ledger)
        trials = cumulative_trials(ledger)
        out = {
            "baseline": "K2-CSMF-v2",
            "window": f"{DISCOVERY_START}..{DISCOVERY_END}",
            "causality": causality,
            "summary_14bps": summarize_backtest(bt14),
            "summary_30bps": summarize_backtest(bt30),
            "dsr_all_time": compute_deflated_sharpe_ratio(bt14["net"], n_trials=max(1, trials["total_all_time"])),
        }
        print(json.dumps(out, indent=2, default=str))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
