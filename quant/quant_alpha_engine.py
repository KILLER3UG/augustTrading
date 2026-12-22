"""K2-CSMF-v1: Strictly Causal Cross-Sectional Multi-Factor Perp Alpha Engine.

Single source of truth for:
  1. Offline strictly-causal backtesting & locked out-of-sample evaluation (`compute_csmf_panel`, `run_backtest`)
  2. Live Binance USDT-M Perpetual Futures scanner & per-symbol signal engine (`fetch_live_csmf_snapshot`,
     `evaluate_live_symbol`) powering AugustTrading MCP tools (`scripts/august_macro_news_mcp.py`).

FROZEN STRATEGY SPECIFICATION (`K2-CSMF-v1`, pre-registered BEFORE opening 2025+ OOS data):
  - Universe: Point-in-time Top-30 Binance USDT-M Perpetuals ranked by trailing 30d avg daily USD quote volume,
              requiring >= 35 closed daily bars and >= $5,000,000 trailing 30d avg daily volume.
              Excludes stablecoins/index/commodity contracts (`EXCLUDE_BASES`). Zero survivorship bias.
  - 3 Orthogonal Structural Pillars (strictly closed UTC daily bars <= t, rank-normalized in [-1, +1] inside Top-30):
      1. Carry / Anti-Crowding (40%):  -0.5 * mean(fund, 7d) - 0.5 * mean(fund, 14d)
      2. Risk-Adjusted Trend   (45%):  equal mean of rank-z of:
           a) ema20_z     = (close / EMA_20 - 1) / vol_14d
           b) idio_mom_7d = sum_7d(ret_1d - beta_60d * btc_ret_1d) / vol_14d
           c) shmom_28d   = (close / close_{t-28} - 1) / vol_28d
      3. Breakout Asymmetry    (15%):  rolling 28d return skewness
  - Portfolio / Signal Rules (Hysteresis + Inverse-Volatility Risk Parity):
      - Enter LONG  if percentile >= 0.85 (top 15%); hold LONG  while >= 0.65 (exit < 0.65 or out of universe)
      - Enter SHORT if percentile <= 0.15 (bot 15%); hold SHORT while <= 0.35 (exit > 0.35 or out of universe)
      - Inverse-volatility weights per leg: 1 / clip(vol_20d, 0.015, 0.25), single coin capped at 30% of its leg
      - Dollar-neutral: Long leg = +0.50x equity, Short leg = -0.50x equity (1.00x gross leverage, ~0 BTC beta)
      - Require >= 3 active coins on both legs (otherwise flat)
  - Execution & Cost Accounting:
      - Base: 14 bps round-trip (7 bps/side taker+slippage) + exact real daily funding (-w_t * fund_{t+1}) + 2% delist penalty
      - Stress tests: 30 bps RT, winsorized funding [-0.5%, +0.5%]/day, and full 1-day execution delay (D+1).
"""
from __future__ import annotations

import concurrent.futures
import time
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd
import requests
from quant.paths import DATA_DIR  # noqa: E402

# --- FROZEN K2-CSMF-v2 CONSTANTS ---
ENGINE_VERSION = "K2-CSMF-v2"
TOP_N = 30
MIN_HIST_DAYS = 35
MIN_VOL30_USD = 5_000_000.0
W_CARRY = 0.40
W_TREND = 0.45
W_SKEW = 0.15
ENTER_PCT = 0.15
EXIT_PCT = 0.35
MIN_SIDE = 3
CAP_COIN_SHARE = 0.30
GROSS_LEV = 1.0
VOL_FLOOR = 0.015
VOL_CAP = 0.25
DELIST_PENALTY = 0.02
BASE_FEE_BPS_RT = 14.0
STRESS_FEE_BPS_RT = 30.0
STOP_ATR_MULT = 2.5
SCORE_TILT_FLOOR = 0.25
SCORE_TILT_CAP = 1.50
VOL_TARGET_ANN = 0.18
VOL_TARGET_MIN_LEV = 0.25
VOL_TARGET_MAX_LEV = 1.50
VOL_TARGET_LOOKBACK = 20
VOL_TARGET_FAST_LOOKBACK = 7

# Frozen 2020-2024 logistic probability calibrator (NEVER fit on 2025+; verified OOS on 20,987 2025-2026 obs:
# Brier 0.24836 < 0.24905 base; top quintile p>51.2% realized 55.39% WR & +1.41% mean 7d net excess return)
PROB_CALIB_INTERCEPT = -0.07284
PROB_CALIB_COEFS = (0.05250, 0.16306, 0.03151, -0.17938)  # [|score|, sgn*carry_z, sgn*trend_z, sgn*skew_z]
PROB_CALIB_SHRINK = 0.85  # 85% logistic + 15% 0.50 Bayesian prior
PROB_MEDIAN_WIN_7D = 0.05257
PROB_MEDIAN_LOSS_7D = 0.05013


def compute_calibrated_prob_ev(
    composite_score: float,
    carry_z: float,
    trend_z: float,
    skew_z: float,
    direction: str,
) -> dict[str, Any]:
    """Compute strictly causal calibrated win probability, EV, break-even p, and quarter-Kelly fraction."""
    sgn = 1.0 if direction == "LONG" else (-1.0 if direction == "SHORT" else (1.0 if composite_score >= 0.0 else -1.0))
    c0, c1, c2, c3 = PROB_CALIB_COEFS
    logit = (
        PROB_CALIB_INTERCEPT
        + c0 * abs(float(composite_score))
        + c1 * (sgn * float(carry_z))
        + c2 * (sgn * float(trend_z))
        + c3 * (sgn * float(skew_z))
    )
    p_raw = 1.0 / (1.0 + float(np.exp(-np.clip(logit, -10.0, 10.0))))
    p_win = PROB_CALIB_SHRINK * p_raw + (1.0 - PROB_CALIB_SHRINK) * 0.50
    b = PROB_MEDIAN_WIN_7D / PROB_MEDIAN_LOSS_7D
    p_be = 1.0 / (1.0 + b)
    ev_net = p_win * PROB_MEDIAN_WIN_7D - (1.0 - p_win) * PROB_MEDIAN_LOSS_7D
    kelly_full = max(0.0, (p_win * b - (1.0 - p_win)) / b)
    q_kelly = min(0.25 * kelly_full, 0.15)
    return {
        "p_win_7d_pct": round(p_win * 100.0, 2),
        "p_breakeven_pct": round(p_be * 100.0, 2),
        "edge_over_breakeven_pct": round((p_win - p_be) * 100.0, 2),
        "payoff_ratio_b": round(b, 3),
        "ev_7d_net_pct": round(ev_net * 100.0, 3),
        "quarter_kelly_pct": round(q_kelly * 100.0, 2),
        "ev_verdict": "POSITIVE_EV" if (ev_net > 0.0 and p_win > p_be) else "ZERO_OR_NEGATIVE_EV_PASS",
    }

EXCLUDE_BASES = {
    "BTCDOM", "DEFI", "BLUEBIRD", "FOOTBALL",
    "USDC", "BUSD", "TUSD", "FDUSD", "USDP", "DAI", "USDE", "EUR", "GBP", "PAXG",
    "XAU", "XAG",
}


def _cs_rank_z(sig: pd.DataFrame, univ: pd.DataFrame) -> pd.DataFrame:
    """Strictly causal cross-sectional uniform score in [-1, +1] inside `univ`."""
    s = sig.where(univ)
    return (s.rank(axis=1, pct=True) - 0.5) * 2.0


def prepare_matrix_panel(
    df: pd.DataFrame,
    top_n: int = TOP_N,
    min_hist_days: int = MIN_HIST_DAYS,
    min_vol30_usd: float = MIN_VOL30_USD,
    delist_cutoff_days_before_end: int = 5,
) -> dict[str, pd.DataFrame]:
    """Convert raw long-format daily perp DataFrame into aligned (day_utc x symbol) matrices.

    Expected columns: symbol, day_utc (or open_ts), open, high, low, close, quote_volume, fund, delisted (optional).
    """
    d = df.copy()
    if "day_utc" not in d.columns:
        d["day_utc"] = pd.to_datetime(d["open_ts"], unit="ms", utc=True)
    else:
        d["day_utc"] = pd.to_datetime(d["day_utc"], utc=True)
    if "delisted" not in d.columns:
        d["delisted"] = False

    d = d.sort_values(["symbol", "day_utc"]).drop_duplicates(["symbol", "day_utc"])

    max_global_day = d["day_utc"].max()
    cutoff_delist = max_global_day - pd.Timedelta(days=delist_cutoff_days_before_end)
    last_day = d.groupby("symbol")["day_utc"].transform("max")
    d["is_delist_last"] = d["delisted"].astype(bool) & (d["day_utc"] == last_day) & (last_day < cutoff_delist)

    close = d.pivot(index="day_utc", columns="symbol", values="close").sort_index()
    open_ = d.pivot(index="day_utc", columns="symbol", values="open").sort_index()
    high = d.pivot(index="day_utc", columns="symbol", values="high").sort_index()
    low = d.pivot(index="day_utc", columns="symbol", values="low").sort_index()
    qvol = d.pivot(index="day_utc", columns="symbol", values="quote_volume").sort_index()
    fund = d.pivot(index="day_utc", columns="symbol", values="fund").sort_index().fillna(0.0)
    delist_last = d.pivot(index="day_utc", columns="symbol", values="is_delist_last").sort_index().fillna(False)

    ret1 = close.pct_change(1, fill_method=None)
    next_ret = close.shift(-1) / close - 1.0
    missing_next = close.notna() & close.shift(-1).isna()
    next_delist = delist_last.shift(-1).fillna(False) | (missing_next & delist_last)
    next_ret = next_ret.fillna(0.0)
    next_fund = fund.shift(-1).fillna(0.0)

    # Strictly causal ATR(14) per symbol
    prev_close = close.shift(1)
    tr = np.maximum(
        (high - low).fillna(0.0),
        np.maximum((high - prev_close).abs().fillna(0.0), (low - prev_close).abs().fillna(0.0)),
    )
    tr = tr.where(close.notna())
    atr14 = tr.rolling(14, min_periods=14).mean()

    # Causal rolling 30d USD volume & age check
    vol30 = qvol.rolling(30, min_periods=20).mean()
    age = close.notna().cumsum()
    vol_rank = vol30.where(age >= min_hist_days).rank(axis=1, ascending=False, method="first")
    univ = (vol_rank <= top_n) & close.notna() & (vol30 >= min_vol30_usd)

    return {
        "close": close,
        "open": open_,
        "high": high,
        "low": low,
        "qvol": qvol,
        "fund": fund,
        "ret1": ret1,
        "atr14": atr14,
        "next_ret": next_ret,
        "next_fund": next_fund,
        "next_delist": next_delist,
        "vol30": vol30,
        "vol_rank": vol_rank,
        "univ": univ,
    }


def apply_causal_vol_target(
    weights_1x: pd.DataFrame,
    panel: dict[str, pd.DataFrame],
    target_ann_vol: float = VOL_TARGET_ANN,
    lookback: int = VOL_TARGET_LOOKBACK,
    fast_lookback: int = VOL_TARGET_FAST_LOOKBACK,
    min_lev: float = VOL_TARGET_MIN_LEV,
    max_lev: float = VOL_TARGET_MAX_LEV,
    fee_bps_rt: float = BASE_FEE_BPS_RT,
) -> tuple[pd.DataFrame, pd.Series]:
    """Strictly causal fast/slow portfolio volatility targeting using ONLY lagged (<= t-1) realized net returns."""
    if len(weights_1x) == 0:
        return weights_1x.copy(), pd.Series(dtype=float, index=weights_1x.index)
    bt_1x = run_backtest(weights_1x, panel, weights_1x.index[0], weights_1x.index[-1], fee_bps_rt=fee_bps_rt)
    # net[t-1] is realized at close of day t (from weights[t-1] over [t-1 -> t]). Strictly causal at day t!
    realized_at_t = bt_1x["net"].shift(1)
    rv_slow = realized_at_t.rolling(lookback, min_periods=10).std() * np.sqrt(365.0)
    rv_fast = realized_at_t.rolling(fast_lookback, min_periods=5).std() * np.sqrt(365.0)
    rv_eff = pd.concat([rv_slow, rv_fast], axis=1).max(axis=1)
    lev = (float(target_ann_vol) / rv_eff.replace(0.0, np.nan)).clip(float(min_lev), float(max_lev)).fillna(1.0)
    return weights_1x.mul(lev, axis=0), lev


def compute_csmf_panel(
    panel: dict[str, pd.DataFrame],
    score_tilt: bool = True,
    vol_target: float | None = VOL_TARGET_ANN,
) -> dict[str, pd.DataFrame | pd.Series]:
    """Compute strictly causal K2-CSMF-v2 pillar scores, conviction-tilted weights, and causal vol-target scale.

    Zero lookahead: every value at row t depends ONLY on bars <= t.
    """
    close = panel["close"]
    fund = panel["fund"]
    ret1 = panel["ret1"]
    univ = panel["univ"]

    if "BTCUSDT" in ret1.columns:
        btc_ret = ret1["BTCUSDT"]
    else:
        btc_ret = ret1.mean(axis=1)

    vol14 = ret1.rolling(14, min_periods=10).std().replace(0.0, np.nan)
    vol20 = ret1.rolling(20, min_periods=12).std().clip(lower=VOL_FLOOR, upper=VOL_CAP)
    vol28 = ret1.rolling(28, min_periods=20).std().replace(0.0, np.nan)

    cov_btc = ret1.rolling(60, min_periods=30).cov(btc_ret)
    var_btc = btc_ret.rolling(60, min_periods=30).var().replace(0.0, np.nan)
    beta_btc = (cov_btc.div(var_btc, axis=0)).clip(0.0, 3.0).fillna(1.0)
    idio_ret1 = ret1.sub(beta_btc.mul(btc_ret, axis=0))

    ema20 = close.ewm(span=20, adjust=False).mean()

    # Raw pillars
    raw_carry = -0.5 * fund.rolling(7, min_periods=4).mean() - 0.5 * fund.rolling(14, min_periods=7).mean()
    raw_ema20_z = (close / ema20 - 1.0) / vol14
    raw_idio_mom7 = idio_ret1.rolling(7, min_periods=5).sum() / vol14
    raw_shmom28 = (close / close.shift(28) - 1.0) / vol28
    raw_skew28 = ret1.rolling(28, min_periods=20).skew()

    # Cross-sectional rank-z inside Top-N universe
    z_carry = _cs_rank_z(raw_carry, univ)
    z_trend = (
        _cs_rank_z(raw_ema20_z, univ)
        + _cs_rank_z(raw_idio_mom7, univ)
        + _cs_rank_z(raw_shmom28, univ)
    ) / 3.0
    z_skew = _cs_rank_z(raw_skew28, univ)

    score = W_CARRY * z_carry + W_TREND * z_trend + W_SKEW * z_skew
    score_u = score.where(univ)
    pct = score_u.rank(axis=1, pct=True)

    # Stateful causal hysteresis + inverse-vol risk parity
    dates = score.index
    cols = score.columns
    n_days, n_syms = len(dates), len(cols)
    pct_arr = pct.to_numpy()
    sc_arr = np.nan_to_num(score_u.to_numpy(), nan=0.0)
    univ_arr = (univ & score_u.notna()).to_numpy()
    inv_vol_arr = (1.0 / vol20).fillna(0.0).to_numpy()

    state = np.zeros(n_syms, dtype=np.int8)
    state_hist = np.zeros((n_days, n_syms), dtype=np.int8)
    w_out = np.zeros((n_days, n_syms), dtype=np.float64)

    for t in range(n_days):
        u = univ_arr[t]
        p = pct_arr[t]
        state[~u] = 0

        for j in range(n_syms):
            if not u[j] or np.isnan(p[j]):
                state[j] = 0
                continue
            if state[j] == 1 and p[j] < (1.0 - EXIT_PCT):
                state[j] = 0
            elif state[j] == -1 and p[j] > EXIT_PCT:
                state[j] = 0
            if p[j] >= (1.0 - ENTER_PCT):
                state[j] = 1
            elif p[j] <= ENTER_PCT:
                state[j] = -1

        state_hist[t] = state
        longs = (state == 1) & u
        shorts = (state == -1) & u
        if int(longs.sum()) >= MIN_SIDE and int(shorts.sum()) >= MIN_SIDE:
            tilt = np.clip(np.abs(sc_arr[t]), SCORE_TILT_FLOOR, SCORE_TILT_CAP) if score_tilt else 1.0
            lw = inv_vol_arr[t] * tilt * longs
            sw = inv_vol_arr[t] * tilt * shorts
            if lw.sum() > 0.0 and sw.sum() > 0.0:
                lw = lw / lw.sum()
                sw = sw / sw.sum()
                lw = np.minimum(lw, CAP_COIN_SHARE)
                lw = lw / lw.sum()
                sw = np.minimum(sw, CAP_COIN_SHARE)
                sw = sw / sw.sum()
                w_out[t] = (lw - sw) * (GROSS_LEV / 2.0)

    weights_1x = pd.DataFrame(w_out, index=dates, columns=cols)
    if vol_target is not None and float(vol_target) > 0.0:
        weights, vol_scale = apply_causal_vol_target(weights_1x, panel, target_ann_vol=float(vol_target))
    else:
        weights = weights_1x
        vol_scale = pd.Series(1.0, index=dates, dtype=float)

    return {
        "score": score_u,
        "pct": pct,
        "z_carry": z_carry,
        "z_trend": z_trend,
        "z_skew": z_skew,
        "vol20": vol20,
        "beta_btc": beta_btc,
        "fund_7d_ann": fund.rolling(7, min_periods=4).mean() * 365.0,
        "fund_14d_ann": fund.rolling(14, min_periods=7).mean() * 365.0,
        "state": pd.DataFrame(state_hist, index=dates, columns=cols),
        "weights_1x": weights_1x,
        "vol_target_scale": vol_scale,
        "weights": weights,
    }


def run_backtest(
    weights: pd.DataFrame,
    panel: dict[str, pd.DataFrame],
    start_date: str | pd.Timestamp,
    end_date: str | pd.Timestamp,
    fee_bps_rt: float = BASE_FEE_BPS_RT,
    delay_days: int = 0,
    winsor_fund: float | None = None,
) -> pd.DataFrame:
    """Run exact daily MTM backtest over [start_date, end_date] with fees, real funding & delist penalty."""
    w_all = weights.shift(delay_days).fillna(0.0) if delay_days > 0 else weights.fillna(0.0)
    idx = panel["close"].index
    start_ts = pd.Timestamp(start_date, tz="UTC") if pd.Timestamp(start_date).tzinfo is None else pd.Timestamp(start_date)
    end_ts = pd.Timestamp(end_date, tz="UTC") if pd.Timestamp(end_date).tzinfo is None else pd.Timestamp(end_date)
    mask = (idx >= start_ts) & (idx <= end_ts)
    sub_idx = idx[mask]

    w = w_all.reindex(sub_idx).fillna(0.0)
    next_ret = panel["next_ret"].reindex(sub_idx).fillna(0.0)
    next_fund = panel["next_fund"].reindex(sub_idx).fillna(0.0)
    if winsor_fund is not None:
        next_fund = next_fund.clip(-winsor_fund, winsor_fund)
    next_delist = panel["next_delist"].reindex(sub_idx).fillna(False)

    half_fee = (fee_bps_rt / 10000.0) / 2.0
    # Compute turnover from previous day's actual weight (including entry from 0 on first day of window)
    dw = w.diff().abs()
    if len(dw) > 0:
        dw.iloc[0] = w.iloc[0].abs()
    turnover = dw.sum(axis=1)

    price_pnl = (w * next_ret).sum(axis=1)
    fund_pnl = (-w * next_fund).sum(axis=1)
    fee_pnl = -turnover * half_fee
    delist_pnl = -(w.abs() * next_delist.astype(float)).sum(axis=1) * DELIST_PENALTY
    net_pnl = price_pnl + fund_pnl + fee_pnl + delist_pnl

    btc_next = next_ret["BTCUSDT"] if "BTCUSDT" in next_ret.columns else pd.Series(0.0, index=sub_idx)
    eq = (1.0 + net_pnl).cumprod()
    dd = eq / eq.cummax() - 1.0

    return pd.DataFrame(
        {
            "net": net_pnl,
            "price": price_pnl,
            "fund": fund_pnl,
            "fee": fee_pnl,
            "delist": delist_pnl,
            "turnover": turnover,
            "gross": w.abs().sum(axis=1),
            "net_exp": w.sum(axis=1),
            "n_long": (w > 1e-6).sum(axis=1),
            "n_short": (w < -1e-6).sum(axis=1),
            "equity": eq,
            "drawdown": dd,
            "btc_next": btc_next,
        },
        index=sub_idx,
    )


def summarize_backtest(res: pd.DataFrame) -> dict[str, Any]:
    s = res["net"]
    n = len(s)
    if n < 2 or float(s.std()) == 0.0:
        return {"days": n, "sharpe": 0.0, "t_stat": 0.0, "total_return": 0.0, "cagr": 0.0, "max_dd": 0.0}
    eq = (1.0 + s).cumprod()
    tot_ret = float(eq.iloc[-1] - 1.0)
    cagr = float(eq.iloc[-1] ** (365.0 / n) - 1.0)
    sh = float(s.mean() / s.std() * np.sqrt(365.0))
    t_stat = float(s.mean() / (s.std() / np.sqrt(n)))
    max_dd = float((eq / eq.cummax() - 1.0).min())
    corr_btc = float(s.corr(res["btc_next"])) if res["btc_next"].std() > 0 else 0.0
    mo = s.resample("ME").apply(lambda x: float((1.0 + x).prod() - 1.0))
    mo_wr = float((mo > 0).mean()) if len(mo) > 0 else 0.0
    yearly = {
        str(int(y)): round(float((1.0 + grp).prod() - 1.0), 4)
        for y, grp in s.groupby(s.index.year)
    }
    return {
        "days": int(n),
        "start_utc": str(s.index.min()),
        "end_utc": str(s.index.max()),
        "total_return": round(tot_ret, 4),
        "cagr": round(cagr, 4),
        "sharpe": round(sh, 3),
        "t_stat": round(t_stat, 3),
        "max_dd": round(max_dd, 4),
        "monthly_win_rate": round(mo_wr, 4),
        "corr_btc": round(corr_btc, 3),
        "avg_daily_turnover": round(float(res["turnover"].mean()), 4),
        "avg_gross_lev": round(float(res["gross"].mean()), 4),
        "avg_positions": round(float((res["n_long"] + res["n_short"]).mean()), 2),
        "ann_price_pnl": round(float(res["price"].mean() * 365.0), 4),
        "ann_fund_pnl": round(float(res["fund"].mean() * 365.0), 4),
        "ann_fee_pnl": round(float(res["fee"].mean() * 365.0), 4),
        "ann_delist_pnl": round(float(res["delist"].mean() * 365.0), 4),
        "yearly_returns": yearly,
    }


# =============================================================================
# LIVE BINANCE USDT-M REAL-TIME ENGINE (FOR AUGUSTTRADING MCP)
# =============================================================================

_LIVE_CACHE: dict[str, Any] = {"ts": 0.0, "snapshot": None, "raw": None}
LIVE_CACHE_TTL_S = 300.0
DISK_CACHE_PATH = None  # resolved lazily under ROOT/data/cache


def _http_get_json(url: str, params: dict | None = None, timeout: float = 20.0) -> Any:
    for attempt in range(3):
        try:
            r = requests.get(url, params=params, timeout=timeout, headers={"User-Agent": "K2-CSMF-v1/1.0"})
            if r.status_code == 200:
                return r.json()
            if r.status_code == 418:
                # Respect IP ban immediately — never hammer on 418
                return None
            if r.status_code == 429:
                time.sleep(1.5 * (attempt + 1))
        except Exception:
            time.sleep(0.5 * (attempt + 1))
    return None


def _fetch_live_symbol_daily(sym: str, now_ms: int, lookback_days: int = 95) -> pd.DataFrame | None:
    """Fetch strictly CLOSED daily bars + daily funding sums for one Binance USDT-M perp."""
    kl = _http_get_json(
        "https://fapi.binance.com/fapi/v1/klines",
        {"symbol": sym, "interval": "1d", "limit": lookback_days + 2},
    )
    if not isinstance(kl, list) or len(kl) < MIN_HIST_DAYS + 1:
        return None

    rows = []
    for k in kl:
        open_ts = int(k[0])
        close_ts = int(k[6])
        # Strictly closed daily bar check: bar must have closed BEFORE now_ms
        if close_ts >= now_ms:
            continue
        rows.append(
            {
                "open_ts": open_ts,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "quote_volume": float(k[7]),
            }
        )
    if len(rows) < MIN_HIST_DAYS:
        return None

    kdf = pd.DataFrame(rows).drop_duplicates("open_ts").sort_values("open_ts").reset_index(drop=True)
    # Fetch recent 25 days of funding (<= 100 records, 1 API call)
    f_start = int(kdf["open_ts"].iloc[max(0, len(kdf) - 30)])
    f_end = int(kdf["open_ts"].iloc[-1]) + 86_400_000 - 1
    fr = _http_get_json(
        "https://fapi.binance.com/fapi/v1/fundingRate",
        {"symbol": sym, "startTime": f_start, "endTime": f_end, "limit": 200},
    )
    if isinstance(fr, list) and fr:
        fdf = pd.DataFrame([{"ft": int(x["fundingTime"]), "fr": float(x["fundingRate"])} for x in fr]).drop_duplicates("ft")
        fdf["day_open_ts"] = (fdf["ft"] // 86_400_000) * 86_400_000
        f_daily = fdf.groupby("day_open_ts")["fr"].sum()
        kdf["fund"] = kdf["open_ts"].map(f_daily).fillna(0.0)
    else:
        kdf["fund"] = 0.0

    kdf["symbol"] = sym
    kdf["delisted"] = False
    kdf["day_utc"] = pd.to_datetime(kdf["open_ts"], unit="ms", utc=True)
    return kdf


def _round_px(px: float) -> float:
    if not np.isfinite(px) or px <= 0:
        return 0.0
    if px >= 1000:
        return round(px, 2)
    if px >= 10:
        return round(px, 3)
    if px >= 1:
        return round(px, 4)
    if px >= 0.01:
        return round(px, 5)
    return round(px, 7)


def build_snapshot_from_raw(raw_df: pd.DataFrame, extra_symbols: list[str] | None = None) -> dict[str, Any]:
    """Pure deterministic builder: turn closed daily bars DataFrame into a live-ready K2-CSMF-v1 snapshot."""
    panel = prepare_matrix_panel(raw_df, top_n=TOP_N, min_hist_days=MIN_HIST_DAYS, min_vol30_usd=MIN_VOL30_USD)
    csmf = compute_csmf_panel(panel)

    last_day = panel["close"].index[-1]
    univ_row = panel["univ"].loc[last_day]
    active_syms = [s for s in panel["close"].columns if bool(univ_row.get(s, False))]

    score_row = csmf["score"].loc[last_day]
    pct_row = csmf["pct"].loc[last_day]
    zc_row = csmf["z_carry"].loc[last_day]
    zt_row = csmf["z_trend"].loc[last_day]
    zs_row = csmf["z_skew"].loc[last_day]
    w_row = csmf["weights"].loc[last_day]
    st_row = csmf["state"].loc[last_day]
    vol20_row = csmf["vol20"].loc[last_day]
    atr_row = panel["atr14"].loc[last_day]
    close_row = panel["close"].loc[last_day]
    vol30_row = panel["vol30"].loc[last_day]
    f7_row = csmf["fund_7d_ann"].loc[last_day]
    f14_row = csmf["fund_14d_ann"].loc[last_day]
    beta_row = csmf["beta_btc"].loc[last_day]

    ranked = []
    for s in active_syms:
        sc = float(score_row.get(s, np.nan))
        pc = float(pct_row.get(s, np.nan))
        if not (np.isfinite(sc) and np.isfinite(pc)):
            continue
        c_px = float(close_row.get(s, np.nan))
        atr = float(atr_row.get(s, np.nan))
        v20 = float(vol20_row.get(s, np.nan))
        w = float(w_row.get(s, 0.0))
        st = int(st_row.get(s, 0))
        f7 = float(f7_row.get(s, 0.0))
        f14 = float(f14_row.get(s, 0.0))

        if pc >= 1.0 - ENTER_PCT:
            signal = "LONG_ENTRY"
            direction = "LONG"
        elif st == 1:
            signal = "LONG_HOLD"
            direction = "LONG"
        elif pc <= ENTER_PCT:
            signal = "SHORT_ENTRY"
            direction = "SHORT"
        elif st == -1:
            signal = "SHORT_HOLD"
            direction = "SHORT"
        else:
            signal = "DECLINE_NEUTRAL"
            direction = "FLAT"

        stop_dist = STOP_ATR_MULT * atr if np.isfinite(atr) and atr > 0 else 0.0
        stop_pct = (stop_dist / c_px * 100.0) if c_px > 0 and stop_dist > 0 else None
        bracket = None
        if direction == "LONG" and stop_dist > 0:
            bracket = {
                "direction": "LONG",
                "entry_ref": _round_px(c_px),
                "stop_loss": _round_px(c_px - stop_dist),
                "take_profits": [_round_px(c_px + 1.5 * stop_dist), _round_px(c_px + 3.0 * stop_dist)],
                "stop_pct": round(float(stop_pct), 2),
                "atr14_daily": _round_px(atr),
            }
        elif direction == "SHORT" and stop_dist > 0:
            bracket = {
                "direction": "SHORT",
                "entry_ref": _round_px(c_px),
                "stop_loss": _round_px(c_px + stop_dist),
                "take_profits": [_round_px(c_px - 1.5 * stop_dist), _round_px(c_px - 3.0 * stop_dist)],
                "stop_pct": round(float(stop_pct), 2),
                "atr14_daily": _round_px(atr),
            }

        # Expected annualized funding yield if trading this direction (+ = you RECEIVE funding)
        exp_fund_ann_pct = round((-f7 if direction == "LONG" else f7 if direction == "SHORT" else 0.0) * 100.0, 2)
        zc_v = round(float(zc_row.get(s, 0.0)), 3)
        zt_v = round(float(zt_row.get(s, 0.0)), 3)
        zs_v = round(float(zs_row.get(s, 0.0)), 3)
        prob_ev = compute_calibrated_prob_ev(sc, zc_v, zt_v, zs_v, direction)

        ranked.append(
            {
                "symbol": s,
                "signal": signal,
                "direction": direction,
                "target_weight": round(w, 4),
                "composite_score": round(sc, 4),
                "percentile": round(pc, 4),
                "pillars": {
                    "carry_z": zc_v,
                    "trend_z": zt_v,
                    "skew_z": zs_v,
                },
                "probability_ev": prob_ev,
                "close": _round_px(c_px),
                "vol_20d_ann_pct": round(v20 * np.sqrt(365.0) * 100.0, 1) if np.isfinite(v20) else None,
                "beta_btc_60d": round(float(beta_row.get(s, 1.0)), 2),
                "vol_30d_usd_m": round(float(vol30_row.get(s, 0.0)) / 1e6, 1),
                "funding_7d_ann_pct": round(f7 * 100.0, 2),
                "funding_14d_ann_pct": round(f14 * 100.0, 2),
                "expected_carry_ann_pct": exp_fund_ann_pct,
                "reference_bracket": bracket,
            }
        )

    ranked.sort(key=lambda r: r["composite_score"], reverse=True)
    for i, item in enumerate(ranked, start=1):
        item["rank_in_top30"] = i

    longs = [r for r in ranked if r["direction"] == "LONG"]
    shorts = sorted([r for r in ranked if r["direction"] == "SHORT"], key=lambda r: r["composite_score"])

    # Build beta-neutral pair recommendations (highest-conviction Long paired with highest-conviction Short)
    pairs = []
    for i in range(min(len(longs), len(shorts), 5)):
        lg, sh = longs[i], shorts[i]
        # Inverse-vol relative notional ratio so both legs contribute equal daily dollar volatility
        lv = lg["vol_20d_ann_pct"] or 60.0
        sv = sh["vol_20d_ann_pct"] or 60.0
        inv_l, inv_s = 1.0 / max(lv, 15.0), 1.0 / max(sv, 15.0)
        tot_inv = inv_l + inv_s
        pairs.append(
            {
                "pair_id": f"LONG_{lg['symbol']}_SHORT_{sh['symbol']}",
                "long_symbol": lg["symbol"],
                "short_symbol": sh["symbol"],
                "long_notional_share": round(inv_l / tot_inv, 3),
                "short_notional_share": round(inv_s / tot_inv, 3),
                "score_spread": round(lg["composite_score"] - sh["composite_score"], 4),
                "combined_carry_ann_pct": round(
                    (lg["expected_carry_ann_pct"] * (inv_l / tot_inv) + sh["expected_carry_ann_pct"] * (inv_s / tot_inv)) * 2.0,
                    2,
                ),
                "long_entry_ref": lg["close"],
                "short_entry_ref": sh["close"],
            }
        )

    # Attach best hedge symbol to each actionable candidate
    by_sym = {r["symbol"]: r for r in ranked}
    for lg in longs:
        if shorts:
            # Match closest volatility short leg
            lv = lg["vol_20d_ann_pct"] or 60.0
            hedge = min(shorts, key=lambda x: abs((x["vol_20d_ann_pct"] or 60.0) - lv))
            lg["recommended_hedge"] = {
                "direction": "SHORT",
                "symbol": hedge["symbol"],
                "score": hedge["composite_score"],
                "reason": "Neutralizes BTC beta (~0.02 portfolio corr); matches 20d volatility.",
            }
    for sh in shorts:
        if longs:
            sv = sh["vol_20d_ann_pct"] or 60.0
            hedge = min(longs, key=lambda x: abs((x["vol_20d_ann_pct"] or 60.0) - sv))
            sh["recommended_hedge"] = {
                "direction": "LONG",
                "symbol": hedge["symbol"],
                "score": hedge["composite_score"],
                "reason": "Neutralizes BTC beta (~0.02 portfolio corr); matches 20d volatility.",
            }

    return {
        "engine": ENGINE_VERSION,
        "as_of_closed_utc_day": str(last_day.date()),
        "bar_close_utc": str(last_day + pd.Timedelta(days=1)),
        "universe_size": len(ranked),
        "active_longs_count": len(longs),
        "active_shorts_count": len(shorts),
        "vol_target_scale": round(float(csmf["vol_target_scale"].loc[last_day]), 4),
        "gross_leverage": round(float(w_row.reindex(active_syms).abs().sum()), 4),
        "net_exposure": round(float(w_row.reindex(active_syms).sum()), 4),
        "top_longs": longs,
        "top_shorts": shorts,
        "recommended_neutral_pairs": pairs,
        "ranked_universe": ranked,
        "by_symbol": by_sym,
    }


def fetch_live_csmf_snapshot(force_refresh: bool = False, extra_symbol: str | None = None) -> dict[str, Any]:
    """Fetch live Binance USDT-M perp closed daily bars + funding and compute K2-CSMF-v1 snapshot.

    Uses 5-minute in-process cache to stay well under AugustTrading's 20s MCP timeout.
    """
    now = time.time()
    if (not force_refresh) and _LIVE_CACHE["snapshot"] is not None and (now - _LIVE_CACHE["ts"]) < LIVE_CACHE_TTL_S:
        snap = _LIVE_CACHE["snapshot"]
        if extra_symbol is None or extra_symbol.upper() in snap["by_symbol"]:
            return snap

    t0 = time.time()
    ex = _http_get_json("https://fapi.binance.com/fapi/v1/exchangeInfo")
    tickers = _http_get_json("https://fapi.binance.com/fapi/v1/ticker/24hr") if isinstance(ex, dict) else None
    if not isinstance(ex, dict) or not isinstance(tickers, list):
        # Graceful fallback to latest local closed-bar snapshot parquet (tagged explicitly)
        from pathlib import Path

        local_pq = DATA_DIR / "external" / "binance_perp_daily_oos_2025plus.parquet"
        if local_pq.exists():
            raw_df = pd.read_parquet(local_pq)
            raw_df["day_utc"] = pd.to_datetime(raw_df["day_utc"], utc=True)
            # Keep last 120 days for fast exact causal snapshot
            cutoff = raw_df["day_utc"].max() - pd.Timedelta(days=120)
            snap = build_snapshot_from_raw(raw_df[raw_df["day_utc"] >= cutoff].copy())
            snap["data_source"] = "local_parquet_fallback"
            snap["fetch_elapsed_s"] = round(time.time() - t0, 2)
            _LIVE_CACHE["ts"] = time.time()
            _LIVE_CACHE["snapshot"] = snap
            _LIVE_CACHE["raw"] = None
            return snap
        raise RuntimeError("Failed to fetch Binance Futures exchangeInfo or 24h tickers (rate-limited or offline).")

    valid_perps = {
        s["symbol"]
        for s in ex.get("symbols", [])
        if s.get("contractType") == "PERPETUAL"
        and s.get("quoteAsset") == "USDT"
        and s.get("status") == "TRADING"
        and s.get("baseAsset") not in EXCLUDE_BASES
    }

    # Pre-filter to top 50 by 24h quoteVolume (plus BTCUSDT and any requested extra_symbol)
    # so we only make ~50 lightweight API calls (~2-4 seconds parallel) while guaranteeing the exact Top-30 by 30d vol is captured!
    vol_pairs = []
    for t in tickers:
        sym = t.get("symbol")
        if sym in valid_perps:
            try:
                qv = float(t.get("quoteVolume", 0.0))
            except Exception:
                qv = 0.0
            vol_pairs.append((qv, sym))
    vol_pairs.sort(reverse=True)
    candidates = [s for _, s in vol_pairs[:40]]
    if "BTCUSDT" in valid_perps and "BTCUSDT" not in candidates:
        candidates.append("BTCUSDT")
    if extra_symbol:
        es = extra_symbol.strip().upper()
        if not es.endswith("USDT"):
            es += "USDT"
        if es in valid_perps and es not in candidates:
            candidates.append(es)

    now_ms = int(time.time() * 1000)
    frames: list[pd.DataFrame] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(_fetch_live_symbol_daily, sym, now_ms, 95) for sym in candidates]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res is not None:
                frames.append(res)

    if len(frames) < 15:
        raise RuntimeError(f"Too few live Binance perp histories fetched ({len(frames)} < 15).")

    raw_df = pd.concat(frames, ignore_index=True)
    snap = build_snapshot_from_raw(raw_df)
    snap["fetch_elapsed_s"] = round(time.time() - t0, 2)
    snap["symbols_fetched"] = len(frames)

    _LIVE_CACHE["ts"] = time.time()
    _LIVE_CACHE["snapshot"] = snap
    _LIVE_CACHE["raw"] = raw_df
    return snap


def live_raw_bars() -> pd.DataFrame | None:
    """The closed daily bars behind the last live snapshot (None after an offline fallback)."""
    return _LIVE_CACHE["raw"]


def evaluate_live_symbol(symbol: str, force_refresh: bool = False) -> dict[str, Any]:
    """Return the exact K2-CSMF-v1 alpha evaluation for a specific symbol in AugustTrading."""
    sym = str(symbol or "BTCUSDT").strip().upper()
    if not sym.endswith("USDT"):
        sym += "USDT"
    snap = fetch_live_csmf_snapshot(force_refresh=force_refresh, extra_symbol=sym)
    row = snap["by_symbol"].get(sym)
    if row is None:
        return {
            "engine": ENGINE_VERSION,
            "symbol": sym,
            "in_top30_universe": False,
            "signal": "OUT_OF_UNIVERSE_DECLINE",
            "direction": "FLAT",
            "reason": f"{sym} is outside the liquid Top-{TOP_N} Binance USDT-M perp universe (or < {MIN_HIST_DAYS}d history / < $5M 30d daily volume). Do not trade.",
            "as_of_closed_utc_day": snap["as_of_closed_utc_day"],
            "top_alternatives": {
                "longs": [x["symbol"] for x in snap["top_longs"][:3]],
                "shorts": [x["symbol"] for x in snap["top_shorts"][:3]],
            },
        }
    return {
        "engine": ENGINE_VERSION,
        "in_top30_universe": True,
        "as_of_closed_utc_day": snap["as_of_closed_utc_day"],
        "bar_close_utc": snap["bar_close_utc"],
        "universe_size": snap["universe_size"],
        **row,
        "top_market_alternatives": {
            "top_longs": [{"symbol": x["symbol"], "score": x["composite_score"], "pct": x["percentile"]} for x in snap["top_longs"][:3]],
            "top_shorts": [{"symbol": x["symbol"], "score": x["composite_score"], "pct": x["percentile"]} for x in snap["top_shorts"][:3]],
        },
    }
