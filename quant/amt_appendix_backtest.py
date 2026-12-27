"""Clock A honest, strictly causal backtest of AMT Appendix (Part 4.4 & 4.5) hypotheses (2020-2024 ONLY).

Companion to `quant/amt_backtest.py` (which stays frozen at H-AMT-12..H-AMT-16). Reuses its exact
hard 2025 seal (`open_ts < 2025-01-01T00:00Z`), next-bar open fills, stop-first priority, 14/30 bps
round-trip fees, funding drag, day-clustered t-stats, and Deflated Sharpe Ratio pass bar.

Pre-registered hypotheses (zero parameter tuning):
  1. HIDDEN_DELTA_DIV (30m, Part 4.5):
       Short: green candle (close > open) + high/extreme volume (>= 1.5x prior 48-bar mean)
              + narrow spread ((high - low) < 0.8 * ATR14) + negative delta (delta < 0)
              at premium (close > prior-48-bar POC).
       Long:  red candle (close < open) + high/extreme volume + narrow spread + positive delta
              at discount (close < prior-48-bar POC).
       Exits: 1 ATR SL, 2 ATR TP, 48-bar time stop (identical to B1..B4).
  2. AMT_DIRECT_OVERRIDE (30m, Part 4.5):
       Direct order-flow confirmation right at VAH/VAL without waiting for a secondary pullback,
       bounded by distance <= 0.5 ATR14 from VAL (long) or VAH (short) so chasing stays blocked.
       Requires VA overlap >= 60%, sweep + reclaim on bar t with high volume (> prior 20-bar mean),
       solid body (>= 60% of range), confirming delta, and BTC 1h EMA50 filter for longs.
       SL: min(VAL, low) - 0.2 ATR (long) / max(VAH, high) + 0.2 ATR (short); TP: VAH / VAL;
       48-bar time stop.
  3. MTF_EMA9_6TO1 (90m direction -> 15m execution, Part 4.4):
       Canonical perp parquet starts at 15m (`5m.parquet` is absent in DATA_DIR). Resampling 6
       closed 15m bars -> 90m reproduces the exact 6:1 HTF/LTF ratio of Part 4.4 with strictly
       milder fee drag than 30m -> 5m (15m ATR is wider than 5m ATR).
       Direction (90m, strictly causal by 90m close timestamp): close_90m > ema9_90m (bullish)
       or close_90m < ema9_90m (bearish).
       Execution (15m): pullback touching 15m EMA9 (low <= ema9_15m < close, close > open for
       long; mirror for short) with volume > prior 20-bar mean.
       Exits: 1 ATR14_15m SL, 2 ATR14_15m TP, 36-bar 15m time stop (matching Part 4.4's 36 LTF bars).

Run: python -m quant.amt_appendix_backtest run [--coins BTC,ETH,...] [--no-record]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from quant import amt_backtest as ab  # noqa: E402
from quant.paths import DATA_DIR, LEDGER_PATH, STATE_DIR  # noqa: E402
from quant.rsi_verifier import (  # noqa: E402
    append_ledger,
    compute_deflated_sharpe_ratio,
    cumulative_trials,
    load_ledger,
)

BAR_15M_MS = 900_000
BAR_90M_MS = 6 * BAR_15M_MS
DIRECT_OVERRIDE_MAX_DIST_ATR = 0.5
MTF_TIME_STOP_BARS = 36
APPENDIX_STRATEGY_IDS: Tuple[str, ...] = (
    "HIDDEN_DELTA_DIV",
    "AMT_DIRECT_OVERRIDE",
    "MTF_EMA9_6TO1",
)
DEFAULT_OUT = STATE_DIR / "amt_appendix_backtest_summary.json"


def resample_15m_to_90m(df15: pd.DataFrame) -> pd.DataFrame:
    """Aggregate closed 15m bars into left-labelled 90m bars (6 children required)."""
    if df15.empty:
        return df15.copy()
    d = df15.sort_values("open_ts").copy()
    d["_bucket"] = ((d["open_ts"] // BAR_90M_MS) * BAR_90M_MS).astype("int64")
    grp = d.groupby("_bucket", sort=True)
    out = pd.DataFrame(
        {
            "open_ts": grp["open_ts"].min(),
            "open": grp["open"].first(),
            "high": grp["high"].max(),
            "low": grp["low"].min(),
            "close": grp["close"].last(),
            "volume": grp["volume"].sum(),
            "taker_buy_base": grp["taker_buy_base"].sum(),
            "_n": grp["open_ts"].count(),
        }
    ).reset_index(drop=True)
    out = out.loc[out["_n"] >= 6].drop(columns=["_n"]).reset_index(drop=True)
    out["delta"] = 2.0 * out["taker_buy_base"] - out["volume"]
    return out


def align_htf_ema9_bias(df_htf: pd.DataFrame, df_ltf: pd.DataFrame, htf_ms: int, ltf_ms: int) -> np.ndarray:
    """Align HTF EMA9 direction (+1 bull, -1 bear, 0 warmup) onto LTF bars strictly causally.

    An HTF bar is visible to an LTF bar ONLY when ``htf_close_ts <= ltf_close_ts``.
    """
    n = len(df_ltf)
    if n == 0 or df_htf.empty:
        return np.zeros(n, dtype=np.int8)
    ema9 = ab.causal_ema(df_htf["close"], 9).to_numpy(dtype=float)
    close_h = df_htf["close"].to_numpy(dtype=float)
    valid = np.isfinite(ema9)
    bias_vals = np.where(close_h > ema9, 1, np.where(close_h < ema9, -1, 0)).astype(np.int8)
    htf_close_ts = ab._ns_index(pd.to_datetime(df_htf["open_ts"], unit="ms", utc=True) + pd.Timedelta(milliseconds=htf_ms))
    ltf_close_ts = ab._ns_index(pd.to_datetime(df_ltf["open_ts"], unit="ms", utc=True) + pd.Timedelta(milliseconds=ltf_ms))
    s = pd.Series(bias_vals[valid], index=htf_close_ts[valid])
    s = s.loc[~s.index.duplicated(keep="last")].sort_index()
    if s.empty:
        return np.zeros(n, dtype=np.int8)
    aligned = s.reindex(s.index.union(ltf_close_ts)).ffill().reindex(ltf_close_ts)
    return aligned.fillna(0).to_numpy(dtype=np.int8)


def hidden_delta_div_signals(df30: pd.DataFrame) -> ab.SignalSet:
    """Part 4.5: green bar + narrow spread + high vol + negative delta at premium (short), mirror long."""
    high, low, close, open_, vol = ab._cols(df30, ("high", "low", "close", "open", "volume"))
    n = len(close)
    atr = ab.causal_atr(df30)
    if n == 0:
        return ab._bracket_signals(df30, np.zeros(0, dtype=bool), np.zeros(0, dtype=bool), atr)
    taker_buy = df30["taker_buy_base"].to_numpy(dtype=float) if "taker_buy_base" in df30.columns else np.full(n, np.nan)
    delta = 2.0 * taker_buy - vol
    tier = ab._volume_tier(vol, mean_win=ab.VA_LOOKBACK)
    narrow = np.isfinite(atr) & (atr > 0.0) & ((high - low) < 0.8 * atr)
    high_vol = tier >= 2
    cand_short = (close > open_) & high_vol & narrow & (delta < 0.0)
    cand_long = (close < open_) & high_vol & narrow & (delta > 0.0)
    cand = cand_short | cand_long
    needed = cand.copy()
    needed[: ab.VA_LOOKBACK] = False
    va = ab.rolling_value_area(
        high, low, close, vol, lookback=ab.VA_LOOKBACK, vol_pct=ab.VA_VOLUME_PCT, bins=ab.VA_BINS, mask=needed
    )
    poc = va["poc"]
    ok_poc = np.isfinite(poc)
    long_ok = cand_long & ok_poc & (close < poc)
    short_ok = cand_short & ok_poc & (close > poc)
    return ab._bracket_signals(df30, long_ok, short_ok, atr)


def amt_direct_override_signals(df30: pd.DataFrame, btc_filter: Optional[np.ndarray] = None) -> ab.SignalSet:
    """Part 4.5: direct order-flow confirmation right at VAH/VAL (bounded <= 0.5 ATR, no pullback wait)."""
    high, low, close, open_, vol = ab._cols(df30, ("high", "low", "close", "open", "volume"))
    n = len(close)
    atr = ab.causal_atr(df30)
    if n == 0:
        return ab.SignalSet(entry=np.zeros(0, dtype=np.int8), sl=np.zeros(0), tp=np.zeros(0))
    taker_buy = df30["taker_buy_base"].to_numpy(dtype=float) if "taker_buy_base" in df30.columns else np.full(n, np.nan)
    delta = 2.0 * taker_buy - vol
    mean_vol = ab._prior_roll(vol, 20, "mean")
    btc_ok = np.ones(n, dtype=bool) if btc_filter is None else np.asarray(btc_filter, dtype=bool)

    rng = high - low
    body_frac = np.where(rng > 0.0, np.abs(close - open_) / np.where(rng > 0.0, rng, 1.0), 0.0)
    vol_ok = np.isfinite(mean_vol) & (vol > mean_vol)
    cand_long = vol_ok & (body_frac >= 0.60) & (delta > 0.0) & (close > open_) & btc_ok
    cand_short = vol_ok & (body_frac >= 0.60) & (delta < 0.0) & (close < open_)
    cand = cand_long | cand_short

    needed = cand.copy()
    needed[:-1] |= cand[1:]
    needed[: ab.VA_LOOKBACK] = False
    va = ab.rolling_value_area(
        high, low, close, vol, lookback=ab.VA_LOOKBACK, vol_pct=ab.VA_VOLUME_PCT, bins=ab.VA_BINS, mask=needed
    )
    poc, vah, val = va["poc"], va["vah"], va["val"]

    sig = np.zeros(n, dtype=np.int8)
    sl = np.full(n, np.nan)
    tp = np.full(n, np.nan)
    for t in np.nonzero(cand)[0]:
        t = int(t)
        if t < ab.VA_LOOKBACK + 1 or not np.isfinite(atr[t]) or atr[t] <= 0.0:
            continue
        if not np.all(np.isfinite([poc[t], vah[t], val[t], poc[t - 1], vah[t - 1], val[t - 1]])):
            continue
        if ab.va_overlap_pct(val[t - 1], vah[t - 1], val[t], vah[t]) < ab.VA_OVERLAP_MIN_PCT:
            continue
        guard = 0.2 * atr[t]
        if cand_long[t] and vah[t] > close[t]:
            # Sweep + direct aggressive reclaim right at VAL (within 0.5 ATR) and strictly in discount
            if low[t] < val[t] < close[t] < poc[t] and (close[t] - val[t]) <= DIRECT_OVERRIDE_MAX_DIST_ATR * atr[t]:
                stop = min(val[t], low[t]) - guard
                if stop < close[t]:
                    sig[t], sl[t], tp[t] = 1, stop, vah[t]
                    continue
        if cand_short[t] and val[t] < close[t]:
            if high[t] > vah[t] > close[t] > poc[t] and (vah[t] - close[t]) <= DIRECT_OVERRIDE_MAX_DIST_ATR * atr[t]:
                stop = max(vah[t], high[t]) + guard
                if stop > close[t]:
                    sig[t], sl[t], tp[t] = -1, stop, val[t]
    return ab.SignalSet(entry=sig, sl=sl, tp=tp, time_stop_bars=ab.EXIT_TIME_STOP_BARS)


def mtf_ema9_6to1_signals(df15: pd.DataFrame) -> ab.SignalSet:
    """Part 4.4 (6:1 ratio): 90m closed-bar EMA9 direction + 15m EMA9 pullback + confirming volume."""
    high, low, close, open_, vol = ab._cols(df15, ("high", "low", "close", "open", "volume"))
    n = len(close)
    atr = ab.causal_atr(df15)
    if n == 0:
        return ab.SignalSet(entry=np.zeros(0, dtype=np.int8), sl=np.zeros(0), tp=np.zeros(0), time_stop_bars=MTF_TIME_STOP_BARS)
    df90 = resample_15m_to_90m(df15)
    htf_bias = align_htf_ema9_bias(df90, df15, htf_ms=BAR_90M_MS, ltf_ms=BAR_15M_MS)
    ema9_15 = ab.causal_ema(df15["close"], 9).to_numpy(dtype=float)
    mean_vol = ab._prior_roll(vol, 20, "mean")
    vol_ok = np.isfinite(mean_vol) & (vol > mean_vol) & np.isfinite(ema9_15)
    long_ok = (htf_bias > 0) & vol_ok & (low <= ema9_15) & (close > ema9_15) & (close > open_)
    short_ok = (htf_bias < 0) & vol_ok & (high >= ema9_15) & (close < ema9_15) & (close < open_)
    s = ab._bracket_signals(df15, long_ok, short_ok, atr)
    return ab.SignalSet(entry=s.entry, sl=s.sl, tp=s.tp, time_stop_bars=MTF_TIME_STOP_BARS)


def simulate_trades_tf(
    df: pd.DataFrame,
    signals: ab.SignalSet,
    funding: Optional[pd.DataFrame],
    fee_bps_rt: float,
    bar_ms: int,
    stats: Optional[Dict[str, Any]] = None,
) -> pd.DataFrame:
    """Run `ab.simulate_trades` using the frame's true `bar_ms` for funding close timestamps."""
    orig = ab.BAR_MS
    ab.BAR_MS = int(bar_ms)
    try:
        return ab.simulate_trades(df, signals, funding=funding, fee_bps_rt=fee_bps_rt, stats=stats)
    finally:
        ab.BAR_MS = orig


def load_appendix_frames(
    data_dir: Path, coins: Sequence[str] = ab.COINS, seal_ms: int = ab.SEAL_TS_MS
) -> Tuple[Dict[str, pd.DataFrame], Dict[str, pd.DataFrame], Dict[str, pd.DataFrame], Dict[str, str], pd.DataFrame]:
    """Load sealed 15m, resampled 30m, funding, and BTC 1h frames (2020-2024 only)."""
    frames15: Dict[str, pd.DataFrame] = {}
    frames30: Dict[str, pd.DataFrame] = {}
    funding: Dict[str, pd.DataFrame] = {}
    missing: Dict[str, str] = {}
    btc_1h = pd.DataFrame()
    start_ms = int(pd.Timestamp(ab.DISCOVERY_START, tz="UTC").timestamp() * 1000)
    for c in coins:
        p15 = data_dir / "canonical" / c / "perp" / "15m.parquet"
        if not p15.exists():
            continue
        raw15 = ab.load_ohlcv_parquet(p15, seal_ms=seal_ms)
        df15 = raw15.loc[raw15["open_ts"] >= start_ms].reset_index(drop=True)
        df15["delta"] = 2.0 * df15["taker_buy_base"] - df15["volume"]
        ab.assert_sealed(df15, seal_ms=seal_ms)
        df30 = ab.resample_15m_to_30m(raw15)
        df30 = df30.loc[df30["open_ts"] >= start_ms].reset_index(drop=True)
        ab.assert_sealed(df30, seal_ms=seal_ms)
        frames15[c] = df15
        frames30[c] = df30
        fdf, reason = ab.load_funding_parquet(data_dir / "canonical" / c / "derivatives" / "funding.parquet", seal_ms=seal_ms)
        funding[c] = fdf
        if reason is not None:
            missing[c] = reason
        if c == "BTC":
            p1h = data_dir / "canonical" / c / "perp" / "1h.parquet"
            if p1h.exists():
                btc_1h = ab.load_ohlcv_parquet(p1h, seal_ms=seal_ms, require_taker=False)
    return frames15, frames30, funding, missing, btc_1h


def run_appendix_backtest(
    data_dir: Path = DATA_DIR,
    coins: Sequence[str] = ab.COINS,
    ledger_path: Path = LEDGER_PATH,
    record: bool = True,
    out_path: Optional[Path] = DEFAULT_OUT,
) -> Dict[str, Any]:
    """Run all three pre-registered Clock A Appendix hypotheses (2020-2024 only)."""
    frames15, frames30, funding, missing, btc_1h = load_appendix_frames(data_dir, coins=coins)
    if not frames30:
        raise FileNotFoundError(f"no canonical 15m parquet found under {data_dir}")
    active_coins = [c for c in coins if c in frames30]
    btc_filter = ab.build_btc_filter_series(btc_1h) if not btc_1h.empty else None
    if record and btc_filter is None:
        raise ValueError("BTC 1h data missing; include BTC in --coins or pass --no-record")

    results: Dict[str, Any] = {}
    daily_returns: Dict[str, Dict[str, pd.Series]] = {}
    sim_stats: Dict[str, Any] = {"skipped_gap_open": 0, "signals_by_strategy": {}}

    for sid in APPENDIX_STRATEGY_IDS:
        trades_by_fee: Dict[float, List[pd.DataFrame]] = {fee: [] for fee in ab.FEE_SCENARIOS}
        for c in active_coins:
            if sid == "HIDDEN_DELTA_DIV":
                df, bar_ms = frames30[c], ab.BAR_MS
                sig = hidden_delta_div_signals(df)
            elif sid == "AMT_DIRECT_OVERRIDE":
                df, bar_ms = frames30[c], ab.BAR_MS
                bf = ab.align_btc_filter(btc_filter, df)
                sig = amt_direct_override_signals(df, btc_filter=bf)
            else:
                df, bar_ms = frames15[c], BAR_15M_MS
                sig = mtf_ema9_6to1_signals(df)
            n_sig = int((sig.entry != 0).sum())
            sim_stats["signals_by_strategy"][sid] = int(sim_stats["signals_by_strategy"].get(sid, 0)) + n_sig
            base = simulate_trades_tf(df, sig, funding=funding.get(c), fee_bps_rt=0.0, bar_ms=bar_ms, stats=sim_stats)
            for fee in ab.FEE_SCENARIOS:
                tr = ab.reprice_trades(base, fee)
                if not tr.empty:
                    tr["coin"] = c
                    trades_by_fee[fee].append(tr)
        results[sid] = {}
        daily_returns[sid] = {}
        for fee in ab.FEE_SCENARIOS:
            all_tr = pd.concat(trades_by_fee[fee], ignore_index=True) if trades_by_fee[fee] else pd.DataFrame()
            results[sid][f"{int(fee)}bps"] = ab.compute_metrics(all_tr)
            daily_returns[sid][f"{int(fee)}bps"] = ab.daily_returns_from_trades(all_tr)

    ledger = load_ledger(ledger_path)
    prior_trials = int(cumulative_trials(ledger)["total_all_time"])
    n_trials = max(1, prior_trials + len(APPENDIX_STRATEGY_IDS))

    dsr_out: Dict[str, Any] = {}
    verdict_out: Dict[str, Any] = {}
    for sid in APPENDIX_STRATEGY_IDS:
        dsr14 = compute_deflated_sharpe_ratio(daily_returns[sid]["14bps"], n_trials=n_trials)
        dsr30 = compute_deflated_sharpe_ratio(daily_returns[sid]["30bps"], n_trials=n_trials)
        dsr_out[sid] = {"14bps": dsr14, "30bps": dsr30}
        verdict, failed = ab.evaluate_verdict(results[sid]["30bps"], dsr30.get("dsr_prob", 0.0))
        verdict_out[sid] = {
            "verdict": verdict,
            "failed_conditions": failed,
            "classification": ab.classify_strategy(results[sid]["30bps"]),
            "pass_rule": "mean_net_r_30bps>0 AND positive_years>=4 AND dsr_prob>=0.95",
        }

    out_doc: Dict[str, Any] = {
        "window": f"{ab.DISCOVERY_START}..{ab.DISCOVERY_END}",
        "fee_scenarios_bps_rt": list(ab.FEE_SCENARIOS),
        "coins": active_coins,
        "funding_missing_coins": missing,
        "timeframe_notes": {
            "HIDDEN_DELTA_DIV": "30m bars resampled from closed 15m bars",
            "AMT_DIRECT_OVERRIDE": "30m bars, bounded <= 0.5 ATR from VAL/VAH, BTC 1h EMA50 gate on longs",
            "MTF_EMA9_6TO1": "90m direction -> 15m execution (exact 6:1 ratio; 5m.parquet absent in DATA_DIR, so 90m->15m is an optimistic fee-drag upper bound on 30m->5m)",
        },
        "strategies": results,
        "sim_stats": sim_stats,
        "dsr": dsr_out,
        "verdict": verdict_out,
        "prior_trials": prior_trials,
        "n_trials_used": n_trials,
    }

    if record:
        run_date = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        ids = ab.next_amt_ledger_ids(ledger, len(APPENDIX_STRATEGY_IDS))
        for i, sid in enumerate(APPENDIX_STRATEGY_IDS):
            m14, m30 = results[sid]["14bps"], results[sid]["30bps"]
            dsr30 = dsr_out[sid]["30bps"]
            vd = verdict_out[sid]
            append_ledger(
                {
                    "id": ids[i],
                    "date": run_date,
                    "family": ab.FAMILY,
                    "name": sid,
                    "trials_consumed": 1,
                    "status": "CANDIDATE_CLOCK_A_PASS" if vd["verdict"] == "PASS" else "REJECTED_DEAD_END",
                    "summary": (
                        f"{sid}: {m30['trades']} trades 2020-2024, mean net R@30bps {m30['mean_r_net']} "
                        f"(gross {m30['mean_r_gross']}, t={m30['gross_t_stat']}), WR {m30['win_rate']}, "
                        f"1% risk equity {m30['total_return_1pct']}, Sharpe {m30['sharpe']}, "
                        f"maxDD {m30['max_dd']}, DSR prob {dsr30['dsr_prob']} (trials {dsr30['n_trials']}), "
                        f"class {vd['classification']}, failed: {vd['failed_conditions']}"
                    ),
                    "trials_total_before": prior_trials,
                    "trials_total_after": prior_trials + len(APPENDIX_STRATEGY_IDS),
                    "mean_r_net_14bps": m14["mean_r_net"],
                    "mean_r_net_30bps": m30["mean_r_net"],
                    "mean_r_gross_30bps": m30["mean_r_gross"],
                    "trades_30bps": m30["trades"],
                    "win_rate_30bps": m30["win_rate"],
                    "total_return_30bps": m30["total_return_1pct"],
                    "sharpe_30bps": m30["sharpe"],
                    "max_dd_30bps": m30["max_dd"],
                    "dsr_prob": dsr30["dsr_prob"],
                    "verdict": vd["verdict"],
                    "failed_conditions": vd["failed_conditions"],
                    "classification": vd["classification"],
                    "timeframe_note": out_doc["timeframe_notes"][sid],
                },
                ledger_path,
            )

    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(out_doc, indent=2, default=str), encoding="utf-8")
    return out_doc


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Clock A AMT Appendix backtest (Part 4.4 & 4.5, 2020-2024 only)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    run_p = sub.add_parser("run", help="Run the AMT Appendix Clock A backtest")
    run_p.add_argument("--coins", type=str, default=",".join(ab.COINS))
    run_p.add_argument("--no-record", action="store_true")
    run_p.add_argument("--out", type=Path, default=DEFAULT_OUT)
    run_p.add_argument("--ledger", type=Path, default=LEDGER_PATH)
    run_p.add_argument("--data-dir", type=Path, default=DATA_DIR)
    args = ap.parse_args(argv)
    coins = [c.strip().upper() for c in args.coins.split(",") if c.strip()]
    doc = run_appendix_backtest(
        data_dir=args.data_dir, coins=coins, ledger_path=args.ledger, record=not args.no_record, out_path=args.out
    )
    print(json.dumps(doc, indent=2, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
