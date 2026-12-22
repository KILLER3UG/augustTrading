"""Live market, macro, Coinbase premium, RSS news, and 12-trap brief builder for K2 Shadow Mode.

Strictly uses CLOSED candles only (drops the currently forming candle on every timeframe) so live
shadow briefs match historical closed-bar conventions with zero intra-bar repainting.

Usage (smoke test):
    python -X utf8 scripts/shadow_feeds.py --symbols BTCUSDT,ETHUSDT,SOLUSDT
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import email.utils
import json
import math
import re
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import requests
import yfinance as yf

FAPI = "https://fapi.binance.com"
SAPI = "https://api.binance.com"
CB_API = "https://api.exchange.coinbase.com"
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

DEFAULT_WATCHLIST = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "LINKUSDT"]

RSS_FEEDS = [
    ("Cointelegraph", "https://cointelegraph.com/rss"),
    ("Decrypt", "https://decrypt.co/feed"),
    ("TheBlock", "https://www.theblock.co/rss.xml"),
    ("YahooFinance", "https://feeds.finance.yahoo.com/rss/2.0/headline?s=BTC-USD,ETH-USD,SOL-USD,QQQ&region=US&lang=en-US"),
]

CATALYST_KEYWORDS = (
    "etf", "sec", "fed", "fomc", "cpi", "inflation", "powell", "rate", "tariff",
    "hack", "exploit", "drain", "unlock", "listing", "delist", "liquidation",
    "blackrock", "binance", "coinbase", "microstrategy", "strategy", "treasury",
    "regulation", "lawsuit", "approval", "outflow", "inflow", "recession", "war",
)

COIN_ALIASES = {
    "BTC": ("btc", "bitcoin"),
    "ETH": ("eth", "ethereum", "ether"),
    "SOL": ("sol", "solana"),
    "XRP": ("xrp", "ripple"),
    "DOGE": ("doge", "dogecoin"),
    "LINK": ("link", "chainlink"),
    "LTC": ("ltc", "litecoin"),
    "BCH": ("bch", "bitcoin cash"),
    "TAO": ("tao", "bittensor"),
    "ADA": ("ada", "cardano"),
    "AVAX": ("avax", "avalanche"),
    "SUI": ("sui",),
    "BNB": ("bnb", "binance coin"),
}

STOP_ATR_MULT = 1.65
TP1_RR = 1.2
TP2_RR = 3.2
ROUND_TRIP_FEE_PCT = 0.0014  # 14 bps RT (5 bps taker + 2 bps slip each side)


def _get(url: str, params: dict | None = None, timeout: int = 12) -> Optional[requests.Response]:
    try:
        r = requests.get(url, params=params, timeout=timeout, headers=UA)
        return r if r.status_code == 200 else None
    except Exception:
        return None


def _klines_df(symbol: str, interval: str, limit: int, spot: bool = False) -> pd.DataFrame:
    base = SAPI if spot else FAPI
    ep = "/api/v3/klines" if spot else "/fapi/v1/klines"
    r = _get(f"{base}{ep}", {"symbol": symbol, "interval": interval, "limit": limit})
    if r is None:
        return pd.DataFrame()
    raw = r.json()
    if not isinstance(raw, list) or len(raw) < 3:
        return pd.DataFrame()
    now_ms = int(time.time() * 1000)
    rows = []
    for k in raw:
        close_ts = int(k[6]) + 1
        # Keep strictly CLOSED candles only
        if close_ts > now_ms:
            continue
        rows.append(
            {
                "open_ts": int(k[0]),
                "bar_close_ts": close_ts,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "quote_volume": float(k[7]),
                "taker_buy_base": float(k[9]),
            }
        )
    return pd.DataFrame(rows)


def _ema(s: pd.Series, span: int) -> pd.Series:
    return s.ewm(span=span, adjust=False).mean()


def _rsi(s: pd.Series, n: int = 14) -> pd.Series:
    d = s.diff()
    up = d.clip(lower=0.0).ewm(alpha=1.0 / n, adjust=False).mean()
    dn = (-d.clip(upper=0.0)).ewm(alpha=1.0 / n, adjust=False).mean()
    rs = up / dn.replace(0.0, np.nan)
    return 100.0 - (100.0 / (1.0 + rs))


def _atr(df: pd.DataFrame, n: int = 14) -> pd.Series:
    pc = df["close"].shift(1)
    tr = pd.concat([df["high"] - df["low"], (df["high"] - pc).abs(), (df["low"] - pc).abs()], axis=1).max(axis=1)
    return tr.ewm(alpha=1.0 / n, adjust=False).mean()


def _tf_trend(df: pd.DataFrame) -> int:
    if len(df) < 25:
        return 0
    c = df["close"]
    e20 = _ema(c, 20)
    e50 = _ema(c, min(50, len(c)))
    last_c, last_20, last_50 = float(c.iloc[-1]), float(e20.iloc[-1]), float(e50.iloc[-1])
    if last_c > last_20 and last_20 > last_50:
        return 1
    if last_c < last_20 and last_20 < last_50:
        return -1
    return 0


def _tf_structure(df: pd.DataFrame, lookback: int = 12) -> int:
    if len(df) < lookback * 2:
        return 0
    h1, h0 = float(df["high"].iloc[-lookback:].max()), float(df["high"].iloc[-2 * lookback : -lookback].max())
    l1, l0 = float(df["low"].iloc[-lookback:].min()), float(df["low"].iloc[-2 * lookback : -lookback].min())
    if h1 > h0 and l1 > l0:
        return 1
    if h1 < h0 and l1 < l0:
        return -1
    return 0


def fetch_news_headlines(max_age_h: float = 24.0) -> List[Dict[str, Any]]:
    now = dt.datetime.now(dt.timezone.utc)
    items: List[Dict[str, Any]] = []

    def _pull_feed(name: str, url: str) -> List[Dict[str, Any]]:
        r = _get(url, timeout=10)
        if r is None:
            return []
        out = []
        try:
            root = ET.fromstring(r.text)
            for it in root.findall(".//item"):
                title = (it.findtext("title") or "").strip()
                pub = (it.findtext("pubDate") or "").strip()
                if not title:
                    continue
                age_h = None
                if pub:
                    try:
                        parsed = email.utils.parsedate_to_datetime(pub)
                        if parsed.tzinfo is None:
                            parsed = parsed.replace(tzinfo=dt.timezone.utc)
                        age_h = (now - parsed.astimezone(dt.timezone.utc)).total_seconds() / 3600.0
                    except Exception:
                        age_h = None
                if age_h is not None and (age_h < -1.0 or age_h > max_age_h):
                    continue
                low = title.lower()
                kw_hits = sum(1 for kw in CATALYST_KEYWORDS if kw in low)
                out.append(
                    {
                        "source": name,
                        "title": re.sub(r"\s+", " ", title),
                        "age_h": round(max(0.0, age_h), 1) if age_h is not None else None,
                        "kw_hits": kw_hits,
                    }
                )
        except Exception:
            return []
        return out

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(_pull_feed, n, u) for n, u in RSS_FEEDS]
        for fut in concurrent.futures.as_completed(futs):
            items.extend(fut.result())

    # Deduplicate by normalized title prefix
    seen = set()
    deduped = []
    for it in sorted(items, key=lambda x: (-(x["kw_hits"] > 0), x["age_h"] if x["age_h"] is not None else 99.0)):
        key = re.sub(r"[^a-z0-9]", "", it["title"].lower())[:48]
        if key in seen:
            continue
        seen.add(key)
        deduped.append(it)
    return deduped


def _fetch_next_fomc_hours() -> Optional[float]:
    r = _get("https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm", timeout=12)
    if r is None:
        return None
    now = pd.Timestamp.now(tz="UTC")
    # Parse both press release links and upcoming scheduled calendar dates
    # Grab all YYYYMM panels and match statement dates where available
    # Simpler reliable check: parse monetaryYYYYMMDDa.htm + scheduled panel dates if future
    now_yr = now.year
    # Look for upcoming FOMC meeting blocks in the current & next year panel
    # Fallback: check exact regex for dates like "December 15-16" inside the panel matching current year
    html = r.text
    months = {
        "January": 1, "February": 2, "March": 3, "April": 4, "May": 5, "June": 6,
        "July": 7, "August": 8, "September": 9, "October": 10, "November": 11, "December": 12,
    }
    upcoming_hrs: List[float] = []
    for yr in (now_yr, now_yr + 1):
        m_panel = re.search(rf"{yr}\s+FOMC\s+Meetings(.*?)(?:{yr-1}\s+FOMC\s+Meetings|</footer>)", html, re.S)
        if not m_panel:
            continue
        block = m_panel.group(1)
        # Rows contain month div and date div like "17-18" or "28-29" or "30-1"
        for m_row in re.finditer(
            r"fomc-meeting__month[^>]*>\s*<strong>([^<]+)</strong>.*?fomc-meeting__date[^>]*>\s*([0-9\-*]+)",
            block,
            re.S,
        ):
            m_str = m_row.group(1).strip()
            d_str = m_row.group(2).strip().replace("*", "")
            # Handle split-month like "April/May" -> second month + second number
            m_parts = [p.strip() for p in m_str.split("/")]
            d_parts = [p.strip() for p in d_str.split("-") if p.strip().isdigit()]
            if not d_parts:
                continue
            mon_name = m_parts[-1]
            if mon_name not in months:
                continue
            day_num = int(d_parts[-1])
            try:
                ts = pd.Timestamp(f"{yr}-{months[mon_name]:02d}-{day_num:02d} 14:00:00", tz="America/New_York").tz_convert("UTC")
                diff_h = (ts - now).total_seconds() / 3600.0
                if diff_h > 0:
                    upcoming_hrs.append(diff_h)
            except Exception:
                continue
    return round(min(upcoming_hrs), 1) if upcoming_hrs else None


def fetch_macro_snapshot() -> Dict[str, Any]:
    """Fetch live TradFi macro, stablecoins, Fear & Greed, Coinbase BTC premium, and FOMC countdown."""
    snap: Dict[str, Any] = {"fetched_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")}

    # 1. TradFi via yfinance (last 60 calendar days -> closed daily bars)
    for name, sym in [("qqq", "QQQ"), ("dxy", "DX-Y.NYB"), ("vix", "^VIX"), ("tnx", "^TNX")]:
        try:
            df = yf.download(sym, period="60d", interval="1d", progress=False, auto_adjust=False)
            if df is None or len(df) < 22:
                continue
            close = df["Close"].iloc[:, 0] if isinstance(df.columns, pd.MultiIndex) else df["Close"]
            close = close.dropna().astype(float)
            # Exclude today's still-open US session bar if timestamp matches today UTC and before 21:00 UTC
            now_utc = pd.Timestamp.now(tz="UTC")
            last_dt = pd.Timestamp(close.index[-1])
            if last_dt.date() == now_utc.date() and now_utc.hour < 21:
                close = close.iloc[:-1]
            if len(close) < 21:
                continue
            last = float(close.iloc[-1])
            sma20 = float(close.iloc[-20:].mean())
            snap[f"{name}_close"] = round(last, 2)
            snap[f"{name}_dist_sma20_pct"] = round((last / sma20 - 1.0) * 100.0, 2)
            snap[f"{name}_ret_5d_pct"] = round((last / float(close.iloc[-6]) - 1.0) * 100.0, 2)
            snap[f"{name}_ret_10d_pct"] = round((last / float(close.iloc[-11]) - 1.0) * 100.0, 2)
            if name == "tnx":
                scale = 100.0 if close.median() < 10.0 else 10.0
                snap["tnx_chg_10d_bps"] = round((last - float(close.iloc[-11])) * scale, 1)
        except Exception:
            continue

    # 2. DeFiLlama stablecoins (total supply 14d & 30d growth)
    r_sc = _get("https://stablecoins.llama.fi/stablecoincharts/all", timeout=15)
    if r_sc is not None:
        try:
            arr = r_sc.json()
            vals = [float(x.get("totalCirculatingUSD", {}).get("peggedUSD", np.nan)) for x in arr[-35:]]
            vals = [v for v in vals if np.isfinite(v) and v > 0]
            if len(vals) >= 31:
                # Use -2 as strictly closed yesterday snapshot
                cur_v = vals[-2]
                snap["stable_total_b"] = round(cur_v / 1e9, 2)
                snap["stable_chg_14d_pct"] = round((cur_v / vals[-16] - 1.0) * 100.0, 2)
                snap["stable_chg_30d_pct"] = round((cur_v / vals[-32] - 1.0) * 100.0, 2)
        except Exception:
            pass

    # 3. Alternative.me Fear & Greed
    r_fg = _get("https://api.alternative.me/fng/?limit=2", timeout=10)
    if r_fg is not None:
        try:
            item = r_fg.json()["data"][0]
            snap["fng_value"] = int(item["value"])
            snap["fng_label"] = str(item.get("value_classification", ""))
        except Exception:
            pass

    # 4. Live Coinbase BTC-USD vs Binance BTCUSDT Spot Premium (last 31 days hourly -> 24h avg & 30d z-score)
    try:
        bn_btc = _klines_df("BTCUSDT", "1h", 750, spot=True)
        now_dt = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0)
        cb_rows = []
        for chunk_i in range(3):  # 3 x 260h = 780h (>30d)
            e = now_dt - dt.timedelta(hours=chunk_i * 260)
            s = e - dt.timedelta(hours=260)
            rc = _get(
                f"{CB_API}/products/BTC-USD/candles",
                {"granularity": 3600, "start": s.isoformat().replace("+00:00", "Z"), "end": e.isoformat().replace("+00:00", "Z")},
                timeout=12,
            )
            if rc is not None:
                cb_rows.extend(rc.json())
        if cb_rows and len(bn_btc) > 200:
            cb_df = pd.DataFrame(cb_rows, columns=["ts_s", "l", "h", "o", "cb_close", "v"]).drop_duplicates("ts_s")
            cb_df["open_ts"] = cb_df["ts_s"].astype("int64") * 1000
            m = bn_btc[["open_ts", "close"]].merge(cb_df[["open_ts", "cb_close"]], on="open_ts", how="inner").sort_values("open_ts")
            if len(m) >= 200:
                prem = ((m["cb_close"] / m["close"] - 1.0) * 10_000.0).clip(-250.0, 250.0)
                p24 = prem.rolling(24, min_periods=12).mean()
                mu = float(p24.iloc[-720:].mean())
                sd = float(p24.iloc[-720:].std())
                last_p24 = float(p24.iloc[-1])
                snap["cb_prem_1h_bps"] = round(float(prem.iloc[-1]), 2)
                snap["cb_prem_24h_bps"] = round(last_p24, 2)
                snap["cb_prem_24h_z30d"] = round((last_p24 - mu) / sd, 2) if sd > 1e-6 else 0.0
    except Exception:
        pass

    # 5. Next scheduled FOMC countdown
    snap["hrs_to_fomc"] = _fetch_next_fomc_hours()

    # 6. BTC reference 7d return (for crypto_lags_qqq trap & market context)
    btc_1h = _klines_df("BTCUSDT", "1h", 200, spot=False)
    if len(btc_1h) >= 170:
        snap["btc_close"] = round(float(btc_1h["close"].iloc[-1]), 1)
        snap["btc_ret_24h_pct"] = round((float(btc_1h["close"].iloc[-1]) / float(btc_1h["close"].iloc[-25]) - 1.0) * 100.0, 2)
        snap["btc_ret_7d_pct"] = round((float(btc_1h["close"].iloc[-1]) / float(btc_1h["close"].iloc[-169]) - 1.0) * 100.0, 2)

    return snap


def fetch_coin_snapshot(symbol: str) -> Optional[Dict[str, Any]]:
    """Fetch closed 1D/4H/1H/15M Binance perp bars, funding, OI, and verified brackets for one symbol."""
    d1 = _klines_df(symbol, "1d", 45, spot=False)
    h4 = _klines_df(symbol, "4h", 60, spot=False)
    h1 = _klines_df(symbol, "1h", 200, spot=False)
    m15 = _klines_df(symbol, "15m", 32, spot=False)
    if min(len(d1), len(h4), len(h1), len(m15)) < 25:
        return None

    # Current closed 1H bar reference
    close = float(h1["close"].iloc[-1])
    bar_close_ts = int(h1["bar_close_ts"].iloc[-1])
    atr_1h = float(_atr(h1, 14).iloc[-1])
    atr_4h = float(_atr(h4, 14).iloc[-1])
    atr_pct = (atr_1h / close) * 100.0
    rsi_1h = float(_rsi(h1["close"], 14).iloc[-1])
    rsi_4h = float(_rsi(h4["close"], 14).iloc[-1])
    rsi_1d = float(_rsi(d1["close"], 14).iloc[-1])

    # Multi-timeframe trends & structures
    t1d, t4h, t1h, t15m = _tf_trend(d1), _tf_trend(h4), _tf_trend(h1), _tf_trend(m15)
    s1d, s4h = _tf_structure(d1, 7), _tf_structure(h4, 10)
    tf_bias = t1d + t4h  # -2..+2
    ret_28d_pct = (float(d1["close"].iloc[-1]) / float(d1["close"].iloc[-29]) - 1.0) * 100.0 if len(d1) >= 29 else np.nan
    ret_24h_pct = (close / float(h1["close"].iloc[-25]) - 1.0) * 100.0
    ret_7d_pct = (close / float(h1["close"].iloc[-169]) - 1.0) * 100.0 if len(h1) >= 169 else np.nan

    # Key levels & 7d range
    sup_48h = float(h1["low"].iloc[-48:].min())
    res_48h = float(h1["high"].iloc[-48:].max())
    lo_7d = float(h1["low"].iloc[-168:].min())
    hi_7d = float(h1["high"].iloc[-168:].max())
    pos_7d = (close - lo_7d) / max(hi_7d - lo_7d, 1e-12)

    # 4H 20-bar box setup + break/retest/fail
    box_h = float(h4["high"].iloc[-21:-1].max())
    box_l = float(h4["low"].iloc[-21:-1].min())
    box_w_atr = (box_h - box_l) / max(atr_4h, 1e-12)
    h4_c = float(h4["close"].iloc[-1])
    break_up_atr = (h4_c - box_h) / max(atr_4h, 1e-12)
    break_dn_atr = (box_l - h4_c) / max(atr_4h, 1e-12)

    # Check failed break within last 6 closed 4H bars
    h4_hi20 = h4["high"].shift(1).rolling(20).max()
    h4_lo20 = h4["low"].shift(1).rolling(20).min()
    up_br = h4["close"] > h4_hi20
    dn_br = h4["close"] < h4_lo20
    lvl_up = pd.Series(np.where(up_br, h4_hi20, np.nan), index=h4.index).shift(1).ffill(limit=5)
    lvl_dn = pd.Series(np.where(dn_br, h4_lo20, np.nan), index=h4.index).shift(1).ffill(limit=5)
    fail_up = bool((not bool(up_br.iloc[-1])) and pd.notna(lvl_up.iloc[-1]) and h4_c < float(lvl_up.iloc[-1]))
    fail_dn = bool((not bool(dn_br.iloc[-1])) and pd.notna(lvl_dn.iloc[-1]) and h4_c > float(lvl_dn.iloc[-1]))
    hold_up = bool((not bool(up_br.iloc[-1])) and pd.notna(lvl_up.iloc[-1]) and h4_c >= float(lvl_up.iloc[-1]))
    hold_dn = bool((not bool(dn_br.iloc[-1])) and pd.notna(lvl_dn.iloc[-1]) and h4_c <= float(lvl_dn.iloc[-1]))

    # 15M wick rejection on last closed 15M candle
    m_o, m_h, m_l, m_c = float(m15["open"].iloc[-1]), float(m15["high"].iloc[-1]), float(m15["low"].iloc[-1]), float(m15["close"].iloc[-1])
    m_rng = max(m_h - m_l, 1e-12)
    upper_wick_share = (m_h - max(m_o, m_c)) / m_rng
    lower_wick_share = (min(m_o, m_c) - m_l) / m_rng
    wick_reject_15m_bear = bool(upper_wick_share >= 0.55 and m_c < m_o)
    wick_reject_15m_bull = bool(lower_wick_share >= 0.55 and m_c > m_o)

    # Order flow & derivatives: 4H perp taker delta + live funding + OI 24h change
    vol4 = float(h1["volume"].iloc[-4:].sum())
    tbuy4 = float(h1["taker_buy_base"].iloc[-4:].sum())
    taker_delta_4h_pct = ((2.0 * tbuy4 - vol4) / max(vol4, 1e-12)) * 100.0

    funding_8h_bps = None
    r_prem = _get(f"{FAPI}/fapi/v1/premiumIndex", {"symbol": symbol}, timeout=8)
    if r_prem is not None:
        try:
            funding_8h_bps = round(float(r_prem.json()["lastFundingRate"]) * 10_000.0, 2)
        except Exception:
            pass

    oi_chg_24h_pct = None
    r_oi = _get(f"{FAPI}/futures/data/openInterestHist", {"symbol": symbol, "period": "1h", "limit": 25}, timeout=8)
    if r_oi is not None:
        try:
            arr = r_oi.json()
            if isinstance(arr, list) and len(arr) >= 24:
                oi0 = float(arr[0]["sumOpenInterestValue"])
                oi1 = float(arr[-1]["sumOpenInterestValue"])
                if oi0 > 0:
                    oi_chg_24h_pct = round((oi1 / oi0 - 1.0) * 100.0, 2)
        except Exception:
            pass

    # Compact 8-bar 1H tape
    tape_parts = []
    for _, row in h1.iloc[-8:].iterrows():
        ret_b = (float(row["close"]) / float(row["open"]) - 1.0) * 100.0
        rng_b = (float(row["high"]) - float(row["low"])) / max(float(row["open"]), 1e-12) * 100.0
        sign = "+" if ret_b >= 0 else ""
        tape_parts.append(f"{sign}{ret_b:.2f}%(r{rng_b:.2f}%)")

    # Verified brackets (1.65 x 1H ATR stop, 1.2R / 3.2R targets)
    stop_dist = STOP_ATR_MULT * atr_1h
    stop_pct = (stop_dist / close) * 100.0
    fee_r = ROUND_TRIP_FEE_PCT / max(stop_dist / close, 1e-9)
    tradeable = stop_pct <= 2.0

    def _r_px(v: float) -> float:
        if close >= 1000:
            return round(v, 2)
        if close >= 10:
            return round(v, 3)
        if close >= 1:
            return round(v, 4)
        return round(v, 5)

    long_bracket = {
        "entry": _r_px(close),
        "stopLoss": _r_px(close - stop_dist),
        "takeProfits": [_r_px(close + TP1_RR * stop_dist), _r_px(close + TP2_RR * stop_dist)],
        "stop_pct": round(stop_pct, 2),
        "fee_r": round(fee_r, 3),
        "tradeable": tradeable,
    }
    short_bracket = {
        "entry": _r_px(close),
        "stopLoss": _r_px(close + stop_dist),
        "takeProfits": [_r_px(close - TP1_RR * stop_dist), _r_px(close - TP2_RR * stop_dist)],
        "stop_pct": round(stop_pct, 2),
        "fee_r": round(fee_r, 3),
        "tradeable": tradeable,
    }

    return {
        "symbol": symbol,
        "bar_close_ts": bar_close_ts,
        "bar_close_utc": dt.datetime.fromtimestamp(bar_close_ts / 1000.0, tz=dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "close": close,
        "atr_1h": atr_1h,
        "atr_pct": round(atr_pct, 2),
        "rsi_1h": round(rsi_1h, 1),
        "rsi_4h": round(rsi_4h, 1),
        "rsi_1d": round(rsi_1d, 1),
        "tf_1d_trend": t1d,
        "tf_4h_trend": t4h,
        "tf_1h_trend": t1h,
        "tf_15m_trend": t15m,
        "tf_1d_struct": s1d,
        "tf_4h_struct": s4h,
        "tf_bias": tf_bias,
        "ret_28d_pct": round(ret_28d_pct, 1) if np.isfinite(ret_28d_pct) else None,
        "ret_24h_pct": round(ret_24h_pct, 2),
        "ret_7d_pct": round(ret_7d_pct, 2) if np.isfinite(ret_7d_pct) else None,
        "sup_48h": _r_px(sup_48h),
        "res_48h": _r_px(res_48h),
        "dist_sup_atr": round((close - sup_48h) / max(atr_1h, 1e-12), 2),
        "dist_res_atr": round((res_48h - close) / max(atr_1h, 1e-12), 2),
        "pos_7d": round(pos_7d, 2),
        "box_h": _r_px(box_h),
        "box_l": _r_px(box_l),
        "box_w_atr": round(box_w_atr, 2),
        "break_up_atr": round(break_up_atr, 2),
        "break_dn_atr": round(break_dn_atr, 2),
        "fail_up": fail_up,
        "fail_dn": fail_dn,
        "hold_up": hold_up,
        "hold_dn": hold_dn,
        "wick_reject_15m_bull": wick_reject_15m_bull,
        "wick_reject_15m_bear": wick_reject_15m_bear,
        "taker_delta_4h_pct": round(taker_delta_4h_pct, 1),
        "funding_8h_bps": funding_8h_bps,
        "oi_chg_24h_pct": oi_chg_24h_pct,
        "tape_8h": " | ".join(tape_parts),
        "long_bracket": long_bracket,
        "short_bracket": short_bracket,
    }


def detect_verified_traps(coin: Dict[str, Any], macro: Dict[str, Any]) -> Dict[str, List[str]]:
    """Flag all 12+ empirically verified technical & cross-market traps (EDGE_FIRST_INVENTORY.md)."""
    long_traps: List[str] = []
    short_traps: List[str] = []

    rsi = coin["rsi_1h"]
    pos7 = coin["pos_7d"]
    bias = coin["tf_bias"]

    # Technical traps (Parts A & C audit)
    if rsi < 30.0:
        long_traps.append(f"RSI_OVERSOLD_FADE (1H RSI {rsi:.1f} < 30; hist -0.13/-0.25R)")
    if rsi > 70.0:
        short_traps.append(f"RSI_OVERBOUGHT_FADE (1H RSI {rsi:.1f} > 70; hist -0.16/-0.13R)")
    if pos7 <= 0.15:
        long_traps.append(f"RANGE_LOW_FADE (7d range pos {pos7:.2f}; hist -0.13/-0.19R)")
    if pos7 >= 0.85:
        short_traps.append(f"RANGE_HIGH_FADE (7d range pos {pos7:.2f}; hist -0.12/-0.14R)")
    if coin["fail_up"]:
        long_traps.append("FAILED_4H_UP_BREAKOUT (closed back inside 4H box)")
    if coin["fail_dn"]:
        short_traps.append("FAILED_4H_DN_BREAKOUT (closed back inside 4H box)")
    if coin["wick_reject_15m_bear"] and bias > 0:
        short_traps.append("WICK_REJECT_15M_SHORT_AGAINST_BIAS (hist -0.12/-0.08R)")

    # Cross-market traps (Path C Batch 1 audit)
    cb_z = macro.get("cb_prem_24h_z30d")
    if cb_z is not None:
        if cb_z > 1.0:
            short_traps.append(f"COINBASE_PREM_HIGH_SHORT (z30d {cb_z:+.2f} > +1.0; US spot buying, hist -0.09/-0.16R)")
        if cb_z < -1.0 and bias <= 0:
            long_traps.append(f"COINBASE_PREM_LOW_LONG (z30d {cb_z:+.2f} < -1.0 in neutral/bear bias; hist -0.21/-0.28R)")

    tnx_bps = macro.get("tnx_chg_10d_bps")
    if tnx_bps is not None and tnx_bps > 15.0:
        long_traps.append(f"TNX_RATE_SHOCK_LONG (US 10Y 10d {tnx_bps:+.1f} bps > +15; hist -0.13/-0.21R)")

    qqq_5d = macro.get("qqq_ret_5d_pct")
    btc_7d = macro.get("btc_ret_7d_pct")
    if qqq_5d is not None and btc_7d is not None and qqq_5d > 1.5 and btc_7d < 0.0:
        long_traps.append(f"CRYPTO_LAGS_QQQ_LONG (QQQ 5d {qqq_5d:+.1f}% vs BTC 7d {btc_7d:+.1f}%; hist -0.15/-0.18R)")

    dxy_10d = macro.get("dxy_ret_10d_pct")
    if dxy_10d is not None:
        if dxy_10d < -0.5:
            short_traps.append(f"DXY_TAILWIND_SHORT (DXY 10d {dxy_10d:+.2f}% < -0.5%; hist -0.11/-0.09R)")
        if dxy_10d > 0.5 and bias == 0:
            long_traps.append(f"DXY_HEADWIND_LONG_NEUTRAL (DXY 10d {dxy_10d:+.2f}% > +0.5% in neutral bias; hist -0.16/-0.17R)")

    hrs_fomc = macro.get("hrs_to_fomc")
    if hrs_fomc is not None and 0.0 < hrs_fomc <= 12.0 and bias < 0:
        short_traps.append(f"PRE_FOMC_12H_SHORT (FOMC in {hrs_fomc:.1f}h; hist -0.10/-0.08R)")

    return {"long": long_traps, "short": short_traps}


def _select_news_for_symbol(symbol: str, news: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    base = symbol.replace("USDT", "")
    aliases = COIN_ALIASES.get(base, (base.lower(),))
    coin_news, market_news = [], []
    for it in news:
        low = it["title"].lower()
        if any(re.search(rf"\b{re.escape(a)}\b", low) for a in aliases):
            coin_news.append(it)
        elif it["kw_hits"] > 0:
            market_news.append(it)
    if len(market_news) < 4:
        for it in news:
            if it not in coin_news and it not in market_news:
                market_news.append(it)
            if len(market_news) >= 5:
                break
    return coin_news[:4], market_news[:5]


def _tr_lbl(v: int) -> str:
    return {1: "UP", -1: "DOWN"}.get(v, "MIXED")


def _fmt_news_line(it: Dict[str, Any]) -> str:
    age = f"{it['age_h']:.0f}h" if it["age_h"] is not None else "?"
    return f"  - [{age} ago | {it['source']}] {it['title']}"


def build_shadow_prompt(
    coin: Dict[str, Any],
    macro: Dict[str, Any],
    news: List[Dict[str, Any]],
    traps: Dict[str, List[str]],
    portfolio_state: Dict[str, Any],
) -> str:
    """Build compact top-down K2 Shadow Mode brief (chart + macro + live news + verified traps)."""
    sym = coin["symbol"]
    coin_news, mkt_news = _select_news_for_symbol(sym, news)

    t28 = f"{coin['ret_28d_pct']:+.1f}%" if coin["ret_28d_pct"] is not None else "n/a"
    bias_txt = "FULL LONG (+2)" if coin["tf_bias"] == 2 else ("FULL SHORT (-2)" if coin["tf_bias"] == -2 else f"MIXED/LEAN ({coin['tf_bias']:+d})")

    # 4H setup description
    if coin["break_up_atr"] > 0:
        setup_txt = f"4H UP break {coin['break_up_atr']:+.2f} ATR past box high {coin['box_h']}" + (" (STRONG)" if coin["break_up_atr"] >= 0.5 else " (WEAK)")
    elif coin["break_dn_atr"] > 0:
        setup_txt = f"4H DOWN break {coin['break_dn_atr']:+.2f} ATR past box low {coin['box_l']}" + (" (STRONG)" if coin["break_dn_atr"] >= 0.5 else " (WEAK)")
    elif coin["fail_up"]:
        setup_txt = f"FAILED 4H UP break (back inside box {coin['box_l']}..{coin['box_h']})"
    elif coin["fail_dn"]:
        setup_txt = f"FAILED 4H DOWN break (back inside box {coin['box_l']}..{coin['box_h']})"
    elif coin["hold_up"]:
        setup_txt = f"Holding above prior 4H UP break (retest zone near {coin['box_h']})"
    elif coin["hold_dn"]:
        setup_txt = f"Holding below prior 4H DOWN break (retest zone near {coin['box_l']})"
    else:
        setup_txt = f"Inside 4H box {coin['box_l']}..{coin['box_h']} (width {coin['box_w_atr']:.1f} ATR4)"

    # Macro line
    m_parts = []
    if "qqq_dist_sma20_pct" in macro:
        m_parts.append(f"QQQ vs 20dSMA {macro['qqq_dist_sma20_pct']:+.2f}% (5d {macro.get('qqq_ret_5d_pct', 0):+.1f}%)")
    if "dxy_ret_10d_pct" in macro:
        m_parts.append(f"DXY 10d {macro['dxy_ret_10d_pct']:+.2f}%")
    if "tnx_chg_10d_bps" in macro:
        m_parts.append(f"US10Y 10d {macro['tnx_chg_10d_bps']:+.1f}bps")
    if "vix_close" in macro:
        m_parts.append(f"VIX {macro['vix_close']:.1f}")
    if "cb_prem_24h_z30d" in macro:
        m_parts.append(f"Coinbase BTC prem 24h {macro['cb_prem_24h_bps']:+.1f}bps (z30d {macro['cb_prem_24h_z30d']:+.2f})")
    if "stable_chg_14d_pct" in macro:
        m_parts.append(f"Stablecoins 14d {macro['stable_chg_14d_pct']:+.2f}%")
    if "fng_value" in macro:
        m_parts.append(f"Fear&Greed {macro['fng_value']} ({macro.get('fng_label','')})")
    if macro.get("hrs_to_fomc") is not None and macro["hrs_to_fomc"] <= 168.0:
        m_parts.append(f"Next FOMC in {macro['hrs_to_fomc']:.0f}h")
    macro_line = " | ".join(m_parts) if m_parts else "n/a"

    # News block
    news_lines = []
    if coin_news:
        news_lines.append(f"  {sym} headlines:")
        news_lines.extend(_fmt_news_line(x) for x in coin_news)
    if mkt_news:
        news_lines.append("  Market/Macro headlines:")
        news_lines.extend(_fmt_news_line(x) for x in mkt_news)
    news_block = "\n".join(news_lines) if news_lines else "  (no fresh catalyst headlines in last 24h)"

    # Traps block
    lt = "; ".join(traps["long"]) if traps["long"] else "NONE"
    st = "; ".join(traps["short"]) if traps["short"] else "NONE"

    # Brackets
    lb, sb = coin["long_bracket"], coin["short_bracket"]
    lb_txt = (
        f"entry={lb['entry']} stopLoss={lb['stopLoss']} takeProfits={lb['takeProfits']} "
        f"(stop {lb['stop_pct']:.2f}%, fee {lb['fee_r']:.3f}R, tradeable={lb['tradeable']})"
    )
    sb_txt = (
        f"entry={sb['entry']} stopLoss={sb['stopLoss']} takeProfits={sb['takeProfits']} "
        f"(stop {sb['stop_pct']:.2f}%, fee {sb['fee_r']:.3f}R, tradeable={sb['tradeable']})"
    )

    fnd = f"{coin['funding_8h_bps']:+.2f}bps" if coin["funding_8h_bps"] is not None else "n/a"
    oi = f"{coin['oi_chg_24h_pct']:+.1f}%" if coin["oi_chg_24h_pct"] is not None else "n/a"
    btc_ctx = (
        f"BTC {macro.get('btc_close','n/a')} (24h {macro.get('btc_ret_24h_pct',0):+.1f}%, 7d {macro.get('btc_ret_7d_pct',0):+.1f}%)"
        if "btc_close" in macro else "n/a"
    )

    return (
        f"ASSET: {sym} | Closed 1H bar: {coin['bar_close_utc']} | Close: {coin['close']} | 24h: {coin['ret_24h_pct']:+.2f}% | 7d: {coin['ret_7d_pct'] if coin['ret_7d_pct'] is not None else 'n/a'}%\n"
        f"1 REGIME: 28d trend {t28} | 1D {_tr_lbl(coin['tf_1d_trend'])} (RSI {coin['rsi_1d']}) | 4H {_tr_lbl(coin['tf_4h_trend'])} (RSI {coin['rsi_4h']}) | Bias: {bias_txt} | {btc_ctx}\n"
        f"2 LOCATION: 48h Sup {coin['sup_48h']} ({coin['dist_sup_atr']:.1f} ATR below) | 48h Res {coin['res_48h']} ({coin['dist_res_atr']:.1f} ATR above) | 7d range pos: {coin['pos_7d']:.2f}\n"
        f"3 SETUP: {setup_txt}\n"
        f"4 TRIGGER: 1H {_tr_lbl(coin['tf_1h_trend'])} (RSI {coin['rsi_1h']}) | 15M {_tr_lbl(coin['tf_15m_trend'])} | 1H ATR {coin['atr_pct']:.2f}% | Last 8x 1H tape: {coin['tape_8h']}\n"
        f"5 FLOW: 4H perp taker delta {coin['taker_delta_4h_pct']:+.1f}% | Funding(8h) {fnd} | OI 24h {oi}\n"
        f"6 MACRO & CROSS-MARKET: {macro_line}\n"
        f"7 LIVE NEWS & CATALYSTS (last 24h):\n{news_block}\n"
        f"8 VERIFIED TRAPS ACTIVE NOW:\n"
        f"  LONG traps : {lt}\n"
        f"  SHORT traps: {st}\n"
        f"VERIFIED LONG BRACKET : {lb_txt}\n"
        f"VERIFIED SHORT BRACKET: {sb_txt}\n"
        f"DESK PORTFOLIO STATE: open_trades={portfolio_state.get('open_count', 0)}, open_heat_pct={portfolio_state.get('open_heat_pct', 0.0):.1f}%, "
        f"session_pnl_r={portfolio_state.get('session_pnl_r', 0.0):+.2f}R\n"
        f"Weigh regime, setup, macro, live news/catalysts, and active traps, then output ONE valid JSON object (present_trade or decline_trade)."
    )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbols", default=",".join(DEFAULT_WATCHLIST[:3]))
    args = ap.parse_args()
    syms = [s.strip().upper() for s in args.symbols.split(",") if s.strip()]

    t0 = time.time()
    macro = fetch_macro_snapshot()
    news = fetch_news_headlines()
    print(f"Fetched macro + {len(news)} news headlines in {time.time() - t0:.1f}s")
    print("Macro:", json.dumps(macro, indent=2))
    for sym in syms:
        coin = fetch_coin_snapshot(sym)
        if coin is None:
            print(f"{sym}: failed to fetch")
            continue
        traps = detect_verified_traps(coin, macro)
        prompt = build_shadow_prompt(coin, macro, news, traps, {"open_count": 0, "open_heat_pct": 0.0, "session_pnl_r": 0.0})
        print(f"\n================ {sym} ({len(prompt)} chars) ================")
        print(prompt)


if __name__ == "__main__":
    main()
