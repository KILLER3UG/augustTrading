"""Daily Live 4-Curve Paper-Trading Proof Desk & Clock B Post-Mortem Engine.

Runs strictly causal daily closed-bar rebalances (designed for 00:05 UTC) on the live
K2-CSMF-v2 Top-30 Binance USDT-M perp universe while tracking 4 parallel paper equity curves:
  1. `pure_taker` : Immediate cross at live L1 bid/ask + 5 bps taker fee.
  2. `maker_sim`  : Passive post-only limit at live L1 bid/ask with hostile strict trade-through
                    verification on real 1m Binance tape (30m window), falling back to taker.
  3. `cloud_veto` : Exact same basket minus validated hard-catalyst cloud-LLM vetoes
                    (exploit/hack, delisting, regulatory action, chain halt, collateral cut),
                    preserving 100% dollar-neutrality and logging exact counterfactual PnL.
  4. `v3_overlay` : `pure_taker` core plus the V3-S1 Spot-Perp carry on idle cash (`1 - core gross`):
                    each coin is long `<SYM>:SPOT` and short the same notional of `<SYM>:CARRY`.

Agent-first JSON CLI (designed for Claude Code, Antigravity, cron, and august-cli):
    python -X utf8 -m quant.paper_desk scan
    python -X utf8 -m quant.paper_desk prepare-veto
    python -X utf8 -m quant.paper_desk apply-veto --file vetoes.json
    python -X utf8 -m quant.paper_desk rebalance [--dry-run]
    python -X utf8 -m quant.paper_desk status [--write]
    python -X utf8 -m quant.paper_desk postmortem --days 7
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import math
import os
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from quant.paths import STATE_DIR  # noqa: E402

from quant.quant_alpha_engine import (  # noqa: E402
    ENGINE_VERSION,
    _http_get_json,
    fetch_live_csmf_snapshot,
    live_raw_bars,
    prepare_matrix_panel,
)
from quant.quant_v3_sleeves import (  # noqa: E402
    SPOT_PERP_UNIVERSE,
    _fetch_spot_symbol_history,
    compute_spot_perp_weights,
)
from quant.shadow_feeds import (  # noqa: E402
    _select_news_for_symbol,
    fetch_macro_snapshot,
    fetch_news_headlines,
)

DEFAULT_DB_PATH = STATE_DIR / "paper_desk.sqlite"
DEFAULT_EVENTS_PATH = STATE_DIR / "paper_desk_events.jsonl"
# The read-only status file the desktop app reads (`src-tauri/src/commands/paper_desk.rs`).
# The app never runs Python: this file is the only bridge between the desk and the UI.
DEFAULT_STATUS_PATH = STATE_DIR / "paper_desk_status.json"

CURVES = ("pure_taker", "maker_sim", "cloud_veto", "v3_overlay")
SPOT_LEG, CARRY_LEG = ":SPOT", ":CARRY"  # overlay legs, kept apart from the core perp book

# Binance USDT-M Perp realistic fee assumptions (VIP0 regular futures tier)
TAKER_FEE_BPS = 5.0
MAKER_FEE_BPS = 2.0
SPOT_TAKER_FEE_BPS = 10.0  # Binance spot VIP0
MODEL_SLIPPAGE_BPS = 2.0  # 2 bps half-spread/impact + 5 bps taker = 7 bps/side = 14 bps RT

# Strict hard-catalyst whitelist for cloud-LLM vetoes (blocks vague sentiment overrides)
ALLOWED_VETO_CATEGORIES = frozenset(
    {
        "EXPLOIT_HACK",
        "DELISTING_NOTICE",
        "REGULATORY_ACTION",
        "CHAIN_HALT",
        "COLLATERAL_OR_MARGIN_CUT",
        "TOKEN_MIGRATION_HALT",
    }
)

GRADUATION_TARGET_DAYS = 60
GRADUATION_MAX_SLIPPAGE_DIFF_BPS = 5.0
GRADUATION_MAX_ABS_BTC_BETA = 0.25


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _day_to_utc_ms(day_str: str) -> int:
    d = dt.datetime.strptime(day_str[:10], "%Y-%m-%d").replace(tzinfo=dt.timezone.utc)
    return int(d.timestamp() * 1000)


# =============================================================================
# SQLITE SCHEMA & PERSISTENCE
# =============================================================================


def init_db(db_path: Path = DEFAULT_DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;

        CREATE TABLE IF NOT EXISTS daily_runs (
            run_day_utc TEXT PRIMARY KEY,
            engine TEXT NOT NULL,
            created_utc TEXT NOT NULL,
            bar_close_utc TEXT,
            vol_target_scale REAL,
            gross_leverage REAL,
            snapshot_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS book_snapshots (
            run_day_utc TEXT NOT NULL,
            symbol TEXT NOT NULL,
            best_bid REAL NOT NULL,
            best_ask REAL NOT NULL,
            mid_px REAL NOT NULL,
            spread_bps REAL NOT NULL,
            mark_px REAL,
            signal_close REAL,
            captured_utc TEXT NOT NULL,
            PRIMARY KEY (run_day_utc, symbol)
        );

        CREATE TABLE IF NOT EXISTS vetoes (
            run_day_utc TEXT NOT NULL,
            symbol TEXT NOT NULL,
            original_direction TEXT NOT NULL,
            original_weight REAL NOT NULL,
            category TEXT NOT NULL,
            headline TEXT NOT NULL,
            rationale TEXT NOT NULL,
            model_source TEXT NOT NULL,
            created_utc TEXT NOT NULL,
            counterfactual_1d_net REAL,
            counterfactual_7d_net REAL,
            PRIMARY KEY (run_day_utc, symbol)
        );

        CREATE TABLE IF NOT EXISTS positions (
            curve TEXT NOT NULL,
            symbol TEXT NOT NULL,
            weight REAL NOT NULL,
            entry_px REAL NOT NULL,
            entry_day_utc TEXT NOT NULL,
            last_mark_px REAL NOT NULL,
            last_updated_utc TEXT NOT NULL,
            PRIMARY KEY (curve, symbol)
        );

        CREATE TABLE IF NOT EXISTS trades (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_day_utc TEXT NOT NULL,
            curve TEXT NOT NULL,
            symbol TEXT NOT NULL,
            prev_weight REAL NOT NULL,
            new_weight REAL NOT NULL,
            delta_weight REAL NOT NULL,
            ref_mid REAL NOT NULL,
            fill_px REAL NOT NULL,
            fill_type TEXT NOT NULL,
            slippage_bps REAL NOT NULL,
            fee_bps REAL NOT NULL,
            fee_drag REAL NOT NULL,
            slippage_drag REAL NOT NULL,
            created_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS daily_equity (
            run_day_utc TEXT NOT NULL,
            curve TEXT NOT NULL,
            equity REAL NOT NULL,
            daily_return REAL NOT NULL,
            price_pnl REAL NOT NULL,
            fund_pnl REAL NOT NULL,
            fee_pnl REAL NOT NULL,
            slippage_pnl REAL NOT NULL,
            turnover REAL NOT NULL,
            gross_lev REAL NOT NULL,
            net_exp REAL NOT NULL,
            n_long INTEGER NOT NULL,
            n_short INTEGER NOT NULL,
            btc_ret REAL NOT NULL,
            PRIMARY KEY (run_day_utc, curve)
        );

        CREATE TABLE IF NOT EXISTS funding_ledger (
            run_day_utc TEXT NOT NULL,
            curve TEXT NOT NULL,
            symbol TEXT NOT NULL,
            funding_time_ms INTEGER NOT NULL,
            funding_rate REAL NOT NULL,
            weight_held REAL NOT NULL,
            fund_pnl REAL NOT NULL,
            PRIMARY KEY (run_day_utc, curve, symbol, funding_time_ms)
        );
        """
    )
    conn.commit()
    return conn


def _append_event(event: Dict[str, Any], events_path: Path = DEFAULT_EVENTS_PATH) -> None:
    events_path.parent.mkdir(parents=True, exist_ok=True)
    with events_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(event, default=str) + "\n")


# =============================================================================
# LIVE BINANCE PUBLIC MARKET DATA FETCHERS (NO AUTH REQUIRED)
# =============================================================================


def fetch_live_l1_book(symbols: Iterable[str]) -> Dict[str, Dict[str, float]]:
    """Fetch live Binance Futures L1 bid/ask + mark price for a set of symbols."""
    want = {s.strip().upper() for s in symbols if s}
    if not want:
        return {}

    book_raw = _http_get_json("https://fapi.binance.com/fapi/v1/ticker/bookTicker")
    mark_raw = _http_get_json("https://fapi.binance.com/fapi/v1/premiumIndex")

    mark_map: Dict[str, float] = {}
    if isinstance(mark_raw, list):
        for row in mark_raw:
            sym = str(row.get("symbol") or "")
            if sym in want:
                try:
                    mark_map[sym] = float(row["markPrice"])
                except Exception:
                    pass

    out: Dict[str, Dict[str, float]] = {}
    if isinstance(book_raw, list):
        for row in book_raw:
            sym = str(row.get("symbol") or "")
            if sym not in want:
                continue
            try:
                bid = float(row["bidPrice"])
                ask = float(row["askPrice"])
                if bid <= 0 or ask <= 0 or ask < bid:
                    continue
                mid = 0.5 * (bid + ask)
                spread_bps = (ask - bid) / mid * 10000.0
                out[sym] = {
                    "best_bid": bid,
                    "best_ask": ask,
                    "mid_px": mid,
                    "spread_bps": round(spread_bps, 3),
                    "mark_px": mark_map.get(sym, mid),
                }
            except Exception:
                continue
    return out


def fetch_funding_events(symbol: str, start_ms: int, end_ms: int) -> List[Dict[str, Any]]:
    """Fetch exact realized Binance 8h funding events in (start_ms, end_ms]."""
    raw = _http_get_json(
        "https://fapi.binance.com/fapi/v1/fundingRate",
        {"symbol": symbol, "startTime": int(start_ms) + 1, "endTime": int(end_ms), "limit": 100},
    )
    if not isinstance(raw, list):
        return []
    events: List[Dict[str, Any]] = []
    for row in raw:
        try:
            ft = int(row["fundingTime"])
            fr = float(row["fundingRate"])
            if start_ms < ft <= end_ms:
                events.append({"funding_time_ms": ft, "funding_rate": fr})
        except Exception:
            continue
    events.sort(key=lambda x: x["funding_time_ms"])
    return events


def fetch_live_spot_book(symbols: Iterable[str]) -> Dict[str, Dict[str, float]]:
    """Live Binance Spot L1 bid/ask, keyed `<SYM>:SPOT`."""
    want = {s.strip().upper() for s in symbols if s}
    raw = _http_get_json("https://api.binance.com/api/v3/ticker/bookTicker") if want else None
    out: Dict[str, Dict[str, float]] = {}
    for row in raw if isinstance(raw, list) else []:
        sym = str(row.get("symbol") or "")
        if sym not in want:
            continue
        bid, ask = float(row.get("bidPrice") or 0.0), float(row.get("askPrice") or 0.0)
        if 0.0 < bid <= ask:
            mid = 0.5 * (bid + ask)
            out[sym + SPOT_LEG] = {
                "best_bid": bid, "best_ask": ask, "mid_px": mid,
                "spread_bps": round((ask - bid) / mid * 10000.0, 3), "mark_px": mid,
            }
    return out


def fetch_live_overlay_notionals(run_day: str) -> Optional[Dict[str, float]]:
    """V3-S1 per-coin notionals (share of overlay capital) at `run_day`'s close.

    None means a feed was missing, so the caller must hold the legs it already has.
    """
    raw = live_raw_bars()
    if raw is None:
        return None
    panel = prepare_matrix_panel(raw)
    day = pd.Timestamp(run_day, tz="UTC")
    if panel["close"].index[-1] != day:
        return None
    fund5_ann = panel["fund"].rolling(5, min_periods=3).mean().loc[day] * 365.0
    # Below the 2% exit level a coin is flat whatever its spot price, so spot is not needed.
    # Only the majors the sleeve was proven on: a hot-funding microcap is a different, untested trade.
    syms = [
        s for s in SPOT_PERP_UNIVERSE
        if s in panel["close"].columns and bool(panel["univ"].loc[day, s]) and fund5_ann[s] >= 0.02
    ]
    start_ms = int(panel["close"].index[0].timestamp() * 1000)
    end_ms = _day_to_utc_ms(run_day) + 86_400_000
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        frames = list(pool.map(lambda s: _fetch_spot_symbol_history(s, start_ms, end_ms), syms))
    if not frames:
        return {}
    if any(f is None or f["day_utc"].iloc[-1] != day for f in frames):
        return None
    spot_close = pd.concat(frames).pivot(index="day_utc", columns="symbol", values="spot_close").sort_index()
    row = compute_spot_perp_weights(panel, spot_close).loc[day]
    return {str(s): float(w) for s, w in row.items() if w > 1e-9}


def fetch_1m_tape_window(symbol: str, start_ms: int, minutes: int = 30) -> List[Dict[str, float]]:
    """Fetch real Binance Futures 1m klines over [start_ms, start_ms + minutes) for maker fill-through."""
    if minutes <= 0:
        return []
    raw = _http_get_json(
        "https://fapi.binance.com/fapi/v1/klines",
        {
            "symbol": symbol,
            "interval": "1m",
            "startTime": int(start_ms),
            "endTime": int(start_ms) + int(minutes) * 60_000,
            "limit": min(int(minutes) + 2, 100),
        },
    )
    if not isinstance(raw, list):
        return []
    bars: List[Dict[str, float]] = []
    for k in raw:
        try:
            bars.append(
                {
                    "open_ts": int(k[0]),
                    "open": float(k[1]),
                    "high": float(k[2]),
                    "low": float(k[3]),
                    "close": float(k[4]),
                }
            )
        except Exception:
            continue
    return bars


# =============================================================================
# PURE DETERMINISTIC PORTFOLIO, VETO & EXECUTION MATH (TESTABLE OFFLINE)
# =============================================================================


def extract_target_weights(snapshot: Dict[str, Any]) -> Dict[str, float]:
    """Extract active non-zero target weights from a K2-CSMF snapshot."""
    weights: Dict[str, float] = {}
    for row in snapshot.get("ranked_universe") or []:
        w = float(row.get("target_weight") or 0.0)
        if abs(w) > 1e-9:
            weights[str(row["symbol"]).upper()] = w
    return weights


def base_symbol(sym: str) -> str:
    """`SOLUSDT:CARRY` -> `SOLUSDT`; a core symbol is returned unchanged."""
    return sym.split(":", 1)[0]


def build_overlay_targets(
    core: Dict[str, float], notionals: Optional[Dict[str, float]], held: Dict[str, float]
) -> Dict[str, float]:
    """Core weights plus equal and opposite spot/carry legs sized on idle cash (`1 - core gross`).

    `notionals` None (feed down) keeps the held pairs, scaled down only if the core now needs the cash.
    """
    idle = min(1.0, max(0.0, 1.0 - sum(abs(w) for w in core.values())))
    if notionals is None:
        pairs = {base_symbol(s): w for s, w in held.items() if s.endswith(SPOT_LEG)}
        used = 2.0 * sum(pairs.values())
        scale = min(1.0, idle / used) if used > 0.0 else 0.0
    else:
        pairs, scale = dict(notionals), idle
    out = dict(core)
    for sym, w in pairs.items():
        leg = round(w * scale, 6)
        if leg > 1e-6:
            out[sym + SPOT_LEG], out[sym + CARRY_LEG] = leg, -leg
    return out


def validate_veto_item(item: Dict[str, Any]) -> Tuple[bool, Optional[str]]:
    """Enforce strict hard-catalyst veto schema so vague sentiment cannot leak alpha."""
    sym = str(item.get("symbol") or "").strip().upper()
    cat = str(item.get("category") or "").strip().upper()
    headline = str(item.get("headline") or "").strip()
    rationale = str(item.get("rationale") or "").strip()
    if not sym or not sym.endswith("USDT"):
        return False, f"Invalid symbol '{sym}' (must end with USDT)"
    if cat not in ALLOWED_VETO_CATEGORIES:
        return (
            False,
            f"Rejected non-hard-catalyst category '{cat}'. Allowed: {sorted(ALLOWED_VETO_CATEGORIES)}",
        )
    if len(headline) < 8:
        return False, "Headline must cite a concrete verifiable news headline (>= 8 chars)"
    if len(rationale) < 12:
        return False, "Rationale must explain the hard-catalyst risk (>= 12 chars)"
    return True, None


def apply_vetoes_dollar_neutral(
    target_weights: Dict[str, float],
    vetoed_symbols: Iterable[str],
    min_remaining_per_leg: int = 2,
) -> Dict[str, float]:
    """Remove vetoed symbols while strictly preserving 100% dollar-neutrality (sum(w) == 0).

    - If >= `min_remaining_per_leg` coins remain on a leg after veto, re-normalize that leg
      to preserve its original gross exposure (matching the opposite leg).
    - If a leg drops below `min_remaining_per_leg` (or becomes empty), flatten BOTH legs
      (or scale both to 0) so the book NEVER carries unhedged directional beta!
    """
    vetoed = {s.strip().upper() for s in vetoed_symbols if s}
    orig_long_gross = sum(w for w in target_weights.values() if w > 0.0)
    orig_short_gross = sum(-w for w in target_weights.values() if w < 0.0)
    target_leg_gross = min(orig_long_gross, orig_short_gross)
    if target_leg_gross <= 1e-9:
        return {}

    rem_longs = {s: w for s, w in target_weights.items() if w > 0.0 and s not in vetoed}
    rem_shorts = {s: -w for s, w in target_weights.items() if w < 0.0 and s not in vetoed}

    if len(rem_longs) < min_remaining_per_leg or len(rem_shorts) < min_remaining_per_leg:
        return {}

    l_sum = sum(rem_longs.values())
    s_sum = sum(rem_shorts.values())
    if l_sum <= 1e-9 or s_sum <= 1e-9:
        return {}

    out: Dict[str, float] = {}
    for s, w in rem_longs.items():
        out[s] = round((w / l_sum) * target_leg_gross, 6)
    for s, w in rem_shorts.items():
        out[s] = round(-(w / s_sum) * target_leg_gross, 6)
    return out


def simulate_execution_fill(
    delta_weight: float,
    book: Dict[str, float],
    curve: str,
    tape_1m: Optional[List[Dict[str, float]]] = None,
    taker_fee_bps: float = TAKER_FEE_BPS,
    maker_fee_bps: float = MAKER_FEE_BPS,
) -> Dict[str, Any]:
    """Simulate realistic execution fill, slippage vs mid (bps), and fee (bps).

    For `pure_taker` & `cloud_veto`:
      - Buy (`delta > 0`): fills at `best_ask`, fee = `taker_fee_bps`.
      - Sell (`delta < 0`): fills at `best_bid`, fee = `taker_fee_bps`.
    For `maker_sim`:
      - Posts passive limit at `best_bid` (buy) or `best_ask` (sell).
      - Strictly hostile fill-through check on 1m tape:
          * Buy fills ONLY if some bar has `low < limit_px` (traded strictly through our bid).
          * Sell fills ONLY if some bar has `high > limit_px` (traded strictly through our ask).
      - If filled -> `fill_type="MAKER_FILLED"`, fee = `maker_fee_bps`, slippage_bps <= 0 (spread capture!).
      - If NOT filled within window -> falls back to last tape bar's `close` (or immediate L1 cross if no tape)
        with `fill_type="MAKER_FALLBACK_TAKER"` and `taker_fee_bps`.
    """
    bid = float(book["best_bid"])
    ask = float(book["best_ask"])
    mid = float(book["mid_px"])
    is_buy = delta_weight > 0.0

    if curve != "maker_sim":
        fill_px = ask if is_buy else bid
        slip_bps = ((fill_px - mid) / mid * 10000.0) if is_buy else ((mid - fill_px) / mid * 10000.0)
        return {
            "ref_mid": mid,
            "fill_px": fill_px,
            "fill_type": "TAKER_L1",
            "slippage_bps": round(slip_bps, 4),
            "fee_bps": float(taker_fee_bps),
        }

    limit_px = bid if is_buy else ask
    ref_mid = mid
    if tape_1m:
        tape_open = float(tape_1m[0]["open"])
        if tape_open > 0 and abs(tape_open - mid) / mid > 0.002:
            # Late/catch-up run: anchor passive limit to the tape window's own opening price
            # (preserving live half-spread %) so maker simulation NEVER compares a later L1
            # price against earlier 1m bars!
            half_sp_ratio = max(ask - bid, 0.0) / (2.0 * mid)
            ref_mid = tape_open
            limit_px = tape_open * (1.0 - half_sp_ratio) if is_buy else tape_open * (1.0 + half_sp_ratio)
    filled = False
    if tape_1m:
        for bar in tape_1m:
            if is_buy and float(bar["low"]) < limit_px:
                filled = True
                break
            if (not is_buy) and float(bar["high"]) > limit_px:
                filled = True
                break

    if filled:
        fill_px = limit_px
        slip_bps = ((fill_px - ref_mid) / ref_mid * 10000.0) if is_buy else ((ref_mid - fill_px) / ref_mid * 10000.0)
        return {
            "ref_mid": ref_mid,
            "fill_px": fill_px,
            "fill_type": "MAKER_FILLED",
            "slippage_bps": round(slip_bps, 4),
            "fee_bps": float(maker_fee_bps),
        }

    # Unfilled passive order falls back to crossing at window end (or immediate L1 if no tape supplied)
    if tape_1m:
        last_close = float(tape_1m[-1]["close"])
        half_spread = ref_mid * (max(ask - bid, 0.0) / (2.0 * mid))
        fill_px = (last_close + half_spread) if is_buy else max(last_close - half_spread, 1e-9)
        fill_type = "MAKER_FALLBACK_TAKER"
    else:
        fill_px = ask if is_buy else bid
        fill_type = "MAKER_NO_TAPE_TAKER"

    slip_bps = ((fill_px - ref_mid) / ref_mid * 10000.0) if is_buy else ((ref_mid - fill_px) / ref_mid * 10000.0)
    return {
        "ref_mid": ref_mid,
        "fill_px": fill_px,
        "fill_type": fill_type,
        "slippage_bps": round(slip_bps, 4),
        "fee_bps": float(taker_fee_bps),
    }


def step_daily_rebalance(
    conn: sqlite3.Connection,
    snapshot: Dict[str, Any],
    l1_books: Dict[str, Dict[str, float]],
    funding_by_symbol: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    tape_1m_by_symbol: Optional[Dict[str, List[Dict[str, float]]]] = None,
    events_path: Optional[Path] = DEFAULT_EVENTS_PATH,
    dry_run: bool = False,
    overlay_notionals: Optional[Dict[str, float]] = None,
) -> Dict[str, Any]:
    """Execute one idempotent daily closed-bar mark-to-market + funding + 4-curve rebalance."""
    run_day = str(snapshot["as_of_closed_utc_day"])
    now_iso = _utc_now_iso()
    funding_by_symbol = funding_by_symbol or {}
    tape_1m_by_symbol = tape_1m_by_symbol or {}

    existing = conn.execute("SELECT run_day_utc FROM daily_runs WHERE run_day_utc = ?", (run_day,)).fetchone()
    if existing is not None:
        return {
            "status": "ALREADY_RECORDED",
            "run_day_utc": run_day,
            "message": f"Daily rebalance for {run_day} was already committed. Idempotent no-op.",
        }

    base_targets = extract_target_weights(snapshot)
    close_map = {
        str(r["symbol"]).upper(): float(r["close"])
        for r in (snapshot.get("ranked_universe") or [])
        if r.get("close")
    }

    # Read any validated vetoes queued for run_day
    veto_rows = conn.execute(
        "SELECT symbol, original_direction, original_weight, category FROM vetoes WHERE run_day_utc = ?",
        (run_day,),
    ).fetchall()
    vetoed_syms = [str(r["symbol"]).upper() for r in veto_rows]
    cloud_targets = apply_vetoes_dollar_neutral(base_targets, vetoed_syms)

    # Ensure every held + target + pending-counterfactual symbol has a valid book
    pending_cf_syms = {
        str(r["symbol"]).upper()
        for r in conn.execute(
            "SELECT DISTINCT symbol FROM vetoes WHERE run_day_utc < ? AND (counterfactual_1d_net IS NULL OR counterfactual_7d_net IS NULL)",
            (run_day,),
        ).fetchall()
    }
    all_needed_syms = set(base_targets.keys()) | set(cloud_targets.keys()) | pending_cf_syms | {"BTCUSDT"}
    prev_pos_by_curve: Dict[str, Dict[str, Dict[str, Any]]] = {}
    for curve in CURVES:
        rows = conn.execute(
            "SELECT symbol, weight, entry_px, entry_day_utc, last_mark_px FROM positions WHERE curve = ?",
            (curve,),
        ).fetchall()
        prev_pos_by_curve[curve] = {str(r["symbol"]).upper(): dict(r) for r in rows}
        all_needed_syms |= set(prev_pos_by_curve[curve].keys())

    held_overlay = {s: float(p["weight"]) for s, p in prev_pos_by_curve["v3_overlay"].items() if ":" in s}
    # A pair opens only when both of its legs have a live book: half a pair is a naked position.
    tradable = None if overlay_notionals is None else {
        s: w for s, w in overlay_notionals.items()
        if s in l1_books and (s + SPOT_LEG in l1_books)
    }
    overlay_targets = build_overlay_targets(base_targets, tradable, held_overlay)
    all_needed_syms |= set(overlay_targets)
    # Mark both legs of a pair live, or neither (last mark): one live leg would book phantom P&L.
    l1_books = dict(l1_books)
    for base in {base_symbol(s) for s in all_needed_syms if ":" in s}:
        if base in l1_books and base + SPOT_LEG in l1_books:
            l1_books[base + CARRY_LEG] = l1_books[base]
        else:
            l1_books.pop(base + SPOT_LEG, None)

    books: Dict[str, Dict[str, float]] = {}
    for sym in sorted(all_needed_syms):
        if sym in l1_books and l1_books[sym].get("mid_px", 0.0) > 0:
            books[sym] = dict(l1_books[sym])
        elif sym in close_map and close_map[sym] > 0:
            px = close_map[sym]
            half_sp = px * (MODEL_SLIPPAGE_BPS / 10000.0)
            books[sym] = {
                "best_bid": px - half_sp,
                "best_ask": px + half_sp,
                "mid_px": px,
                "spread_bps": round(2.0 * MODEL_SLIPPAGE_BPS, 3),
                "mark_px": px,
            }
        else:
            # Last resort: carry previous mark price so book stays finite
            prev_mark = None
            for curve in CURVES:
                if sym in prev_pos_by_curve[curve]:
                    prev_mark = float(prev_pos_by_curve[curve][sym]["last_mark_px"])
                    break
            if prev_mark and prev_mark > 0:
                books[sym] = {
                    "best_bid": prev_mark,
                    "best_ask": prev_mark,
                    "mid_px": prev_mark,
                    "spread_bps": 0.0,
                    "mark_px": prev_mark,
                }

    # BTC daily return from previous daily_runs book_snapshot (for live beta tracking)
    prev_btc = conn.execute(
        "SELECT mid_px FROM book_snapshots WHERE symbol = 'BTCUSDT' AND run_day_utc < ? ORDER BY run_day_utc DESC LIMIT 1",
        (run_day,),
    ).fetchone()
    btc_mid_now = books.get("BTCUSDT", {}).get("mid_px")
    btc_ret = 0.0
    if prev_btc is not None and btc_mid_now and float(prev_btc["mid_px"]) > 0:
        btc_ret = float(btc_mid_now) / float(prev_btc["mid_px"]) - 1.0

    curve_results: Dict[str, Any] = {}
    curve_targets = {
        "pure_taker": base_targets,
        "maker_sim": base_targets,
        "cloud_veto": cloud_targets,
        "v3_overlay": overlay_targets,
    }

    pending_trades: List[Tuple[Any, ...]] = []
    pending_funding: List[Tuple[Any, ...]] = []
    pending_positions: Dict[str, Dict[str, Tuple[float, float, str, float]]] = {c: {} for c in CURVES}
    pending_equity: List[Tuple[Any, ...]] = []

    for curve in CURVES:
        prev_eq_row = conn.execute(
            "SELECT equity FROM daily_equity WHERE curve = ? AND run_day_utc < ? ORDER BY run_day_utc DESC LIMIT 1",
            (curve, run_day),
        ).fetchone()
        prev_equity = float(prev_eq_row["equity"]) if prev_eq_row is not None else 1.0

        prev_pos = prev_pos_by_curve[curve]
        targets = curve_targets[curve]

        # 1. Mark-to-market price PnL + realized 8h funding PnL on previously held positions
        price_pnl = 0.0
        fund_pnl = 0.0
        for sym, pos in prev_pos.items():
            w_prev = float(pos["weight"])
            px_prev = float(pos["last_mark_px"])
            px_now = float(books[sym]["mid_px"]) if sym in books else px_prev
            if px_prev > 0:
                price_pnl += w_prev * (px_now / px_prev - 1.0)
            for fev in [] if sym.endswith(SPOT_LEG) else funding_by_symbol.get(base_symbol(sym)) or []:
                fr = float(fev["funding_rate"])
                ft = int(fev["funding_time_ms"])
                f_contribution = -w_prev * fr
                fund_pnl += f_contribution
                pending_funding.append((run_day, curve, sym, ft, fr, w_prev, f_contribution))

        # 2. Compute rebalance trades from prev_pos -> targets
        fee_pnl = 0.0
        slippage_pnl = 0.0
        turnover = 0.0
        curve_trades_summary: List[Dict[str, Any]] = []

        syms_union = sorted(set(prev_pos.keys()) | set(targets.keys()))
        for sym in syms_union:
            w_prev = float(prev_pos[sym]["weight"]) if sym in prev_pos else 0.0
            w_new = float(targets.get(sym, 0.0))
            dw = w_new - w_prev
            if abs(dw) > 1e-6:
                book = books[sym]
                fill = simulate_execution_fill(
                    dw, book, curve=curve, tape_1m=tape_1m_by_symbol.get(sym),
                    taker_fee_bps=SPOT_TAKER_FEE_BPS if sym.endswith(SPOT_LEG) else TAKER_FEE_BPS,
                )
                abs_dw = abs(dw)
                turnover += abs_dw
                fee_drag = -abs_dw * (fill["fee_bps"] / 10000.0)
                slip_drag = -abs_dw * (fill["slippage_bps"] / 10000.0)
                fee_pnl += fee_drag
                slippage_pnl += slip_drag
                pending_trades.append(
                    (
                        run_day,
                        curve,
                        sym,
                        w_prev,
                        w_new,
                        dw,
                        float(fill.get("ref_mid", book["mid_px"])),
                        float(fill["fill_px"]),
                        str(fill["fill_type"]),
                        float(fill["slippage_bps"]),
                        float(fill["fee_bps"]),
                        fee_drag,
                        slip_drag,
                        now_iso,
                    )
                )
                curve_trades_summary.append(
                    {
                        "symbol": sym,
                        "delta_weight": round(dw, 5),
                        "fill_type": fill["fill_type"],
                        "slippage_bps": fill["slippage_bps"],
                        "fee_bps": fill["fee_bps"],
                    }
                )
            if abs(w_new) > 1e-6:
                mark_now = float(books[sym]["mid_px"])
                if sym in prev_pos and math.copysign(1.0, w_prev) == math.copysign(1.0, w_new):
                    entry_px = float(prev_pos[sym]["entry_px"])
                    entry_day = str(prev_pos[sym]["entry_day_utc"])
                else:
                    entry_px = mark_now
                    entry_day = run_day
                pending_positions[curve][sym] = (w_new, entry_px, entry_day, mark_now)

        daily_ret = price_pnl + fund_pnl + fee_pnl + slippage_pnl
        new_equity = prev_equity * (1.0 + daily_ret)
        gross_lev = sum(abs(w) for w in targets.values())
        net_exp = sum(targets.values())
        n_long = sum(1 for w in targets.values() if w > 1e-6)
        n_short = sum(1 for w in targets.values() if w < -1e-6)

        pending_equity.append(
            (
                run_day,
                curve,
                new_equity,
                daily_ret,
                price_pnl,
                fund_pnl,
                fee_pnl,
                slippage_pnl,
                turnover,
                gross_lev,
                net_exp,
                n_long,
                n_short,
                btc_ret,
            )
        )
        curve_results[curve] = {
            "equity": round(new_equity, 6),
            "daily_return_pct": round(daily_ret * 100.0, 4),
            "price_pnl_pct": round(price_pnl * 100.0, 4),
            "fund_pnl_pct": round(fund_pnl * 100.0, 4),
            "fee_pnl_pct": round(fee_pnl * 100.0, 4),
            "slippage_pnl_pct": round(slippage_pnl * 100.0, 4),
            "turnover": round(turnover, 4),
            "gross_leverage": round(gross_lev, 4),
            "net_exposure": round(net_exp, 6),
            "n_long": n_long,
            "n_short": n_short,
            "trades_count": len(curve_trades_summary),
            "trades": curve_trades_summary,
        }

    if dry_run:
        return {
            "status": "DRY_RUN",
            "run_day_utc": run_day,
            "overlay_feed": "live" if overlay_notionals is not None else "missing_held_prior_legs",
            "engine": snapshot.get("engine", ENGINE_VERSION),
            "vetoed_symbols": vetoed_syms,
            "curves": curve_results,
        }

    with conn:
        conn.execute(
            "INSERT INTO daily_runs (run_day_utc, engine, created_utc, bar_close_utc, vol_target_scale, gross_leverage, snapshot_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                run_day,
                str(snapshot.get("engine", ENGINE_VERSION)),
                now_iso,
                str(snapshot.get("bar_close_utc") or ""),
                float(snapshot.get("vol_target_scale") or 1.0),
                float(snapshot.get("gross_leverage") or 0.0),
                json.dumps(
                    {
                        "engine": snapshot.get("engine", ENGINE_VERSION),
                        "as_of_closed_utc_day": run_day,
                        "vol_target_scale": snapshot.get("vol_target_scale"),
                        "gross_leverage": snapshot.get("gross_leverage"),
                        "active_longs": [x["symbol"] for x in snapshot.get("top_longs") or []],
                        "active_shorts": [x["symbol"] for x in snapshot.get("top_shorts") or []],
                        "target_weights": base_targets,
                    },
                    default=str,
                ),
            ),
        )
        for sym, b in books.items():
            conn.execute(
                "INSERT OR REPLACE INTO book_snapshots "
                "(run_day_utc, symbol, best_bid, best_ask, mid_px, spread_bps, mark_px, signal_close, captured_utc) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    run_day,
                    sym,
                    float(b["best_bid"]),
                    float(b["best_ask"]),
                    float(b["mid_px"]),
                    float(b["spread_bps"]),
                    float(b.get("mark_px", b["mid_px"])),
                    float(close_map.get(sym, b["mid_px"])),
                    now_iso,
                ),
            )
        conn.executemany(
            "INSERT INTO trades (run_day_utc, curve, symbol, prev_weight, new_weight, delta_weight, ref_mid, fill_px, "
            "fill_type, slippage_bps, fee_bps, fee_drag, slippage_drag, created_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            pending_trades,
        )
        conn.executemany(
            "INSERT OR IGNORE INTO funding_ledger (run_day_utc, curve, symbol, funding_time_ms, funding_rate, weight_held, fund_pnl) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            pending_funding,
        )
        for curve in CURVES:
            conn.execute("DELETE FROM positions WHERE curve = ?", (curve,))
            for sym, (w, epx, eday, mpx) in pending_positions[curve].items():
                conn.execute(
                    "INSERT INTO positions (curve, symbol, weight, entry_px, entry_day_utc, last_mark_px, last_updated_utc) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (curve, sym, w, epx, eday, mpx, now_iso),
                )
        conn.executemany(
            "INSERT INTO daily_equity (run_day_utc, curve, equity, daily_return, price_pnl, fund_pnl, fee_pnl, slippage_pnl, "
            "turnover, gross_lev, net_exp, n_long, n_short, btc_ret) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            pending_equity,
        )

    # Update counterfactual PnL on prior vetoes now that new book_snapshots exist
    updated_cf = update_veto_counterfactuals(conn, run_day, funding_by_symbol)

    result = {
        "status": "COMMITTED",
        "run_day_utc": run_day,
        "overlay_feed": "live" if overlay_notionals is not None else "missing_held_prior_legs",
        "engine": snapshot.get("engine", ENGINE_VERSION),
        "vetoed_symbols": vetoed_syms,
        "counterfactuals_updated": updated_cf,
        "curves": curve_results,
    }
    if events_path is not None:
        _append_event({"type": "daily_rebalance", "ts_utc": now_iso, **result}, events_path)
    return result


def update_veto_counterfactuals(
    conn: sqlite3.Connection,
    current_day: str,
    funding_by_symbol: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    funding_fetcher: Optional[Callable[[str, int, int], List[Dict[str, Any]]]] = None,
) -> int:
    """Fill counterfactual 1d and 7d net PnL for past cloud-LLM vetoes using realized book snapshots.

    Convention: positive `counterfactual_*_net` means the vetoed trade WOULD HAVE MADE MONEY
    (i.e. veto hurt us); negative means the vetoed trade WOULD HAVE LOST MONEY (veto saved us!).
    """
    funding_by_symbol = funding_by_symbol or {}
    rows = conn.execute(
        "SELECT run_day_utc, symbol, original_weight, counterfactual_1d_net, counterfactual_7d_net "
        "FROM vetoes WHERE run_day_utc < ? AND (counterfactual_1d_net IS NULL OR counterfactual_7d_net IS NULL)",
        (current_day,),
    ).fetchall()
    updated = 0
    d_cur = dt.datetime.strptime(current_day[:10], "%Y-%m-%d").date()

    with conn:
        for r in rows:
            vday = str(r["run_day_utc"])
            sym = str(r["symbol"]).upper()
            w = float(r["original_weight"])
            d_v = dt.datetime.strptime(vday[:10], "%Y-%m-%d").date()
            age_days = (d_cur - d_v).days

            p0_row = conn.execute(
                "SELECT mid_px FROM book_snapshots WHERE run_day_utc = ? AND symbol = ?",
                (vday, sym),
            ).fetchone()
            p1_row = conn.execute(
                "SELECT mid_px FROM book_snapshots WHERE run_day_utc = ? AND symbol = ?",
                (current_day, sym),
            ).fetchone()
            if p0_row is None or p1_row is None or float(p0_row["mid_px"]) <= 0:
                continue

            ret = float(p1_row["mid_px"]) / float(p0_row["mid_px"]) - 1.0
            rt_cost = abs(w) * (2.0 * (TAKER_FEE_BPS + MODEL_SLIPPAGE_BPS) / 10000.0)

            # Sum realized funding over the full (vday -> current_day] window (multi-day for 7d!)
            if age_days == 1 and sym in funding_by_symbol:
                f_events = funding_by_symbol[sym]
            elif funding_fetcher is not None:
                f_events = funding_fetcher(sym, _day_to_utc_ms(vday) + 86_400_000, _day_to_utc_ms(current_day) + 86_400_000)
            else:
                # Fallback to logged funding_ledger rows across the exact window
                fl_rows = conn.execute(
                    "SELECT DISTINCT funding_time_ms, funding_rate FROM funding_ledger "
                    "WHERE symbol = ? AND run_day_utc > ? AND run_day_utc <= ?",
                    (sym, vday, current_day),
                ).fetchall()
                f_events = [{"funding_rate": float(x["funding_rate"])} for x in fl_rows] or funding_by_symbol.get(sym, [])

            f_sum = sum(float(x["funding_rate"]) for x in f_events)
            cf_net = w * ret - w * f_sum - rt_cost

            if age_days == 1 and r["counterfactual_1d_net"] is None:
                conn.execute(
                    "UPDATE vetoes SET counterfactual_1d_net = ? WHERE run_day_utc = ? AND symbol = ?",
                    (round(cf_net, 6), vday, sym),
                )
                updated += 1
            if age_days >= 7 and r["counterfactual_7d_net"] is None:
                conn.execute(
                    "UPDATE vetoes SET counterfactual_7d_net = ? WHERE run_day_utc = ? AND symbol = ?",
                    (round(cf_net, 6), vday, sym),
                )
                updated += 1
    return updated


def record_vetoes(
    conn: sqlite3.Connection,
    run_day_utc: str,
    veto_items: List[Dict[str, Any]],
    target_weights: Dict[str, float],
    model_source: str = "cloud_llm",
    events_path: Optional[Path] = DEFAULT_EVENTS_PATH,
) -> Dict[str, Any]:
    """Validate and persist hard-catalyst cloud-LLM vetoes for a given UTC day.

    Refuses post-hoc vetoes if `run_day_utc` has already been committed in `daily_runs`
    so the veto audit ledger can never be back-filled with hindsight.
    """
    already = conn.execute("SELECT 1 FROM daily_runs WHERE run_day_utc = ?", (run_day_utc,)).fetchone()
    if already is not None:
        return {
            "run_day_utc": run_day_utc,
            "model_source": model_source,
            "accepted_count": 0,
            "rejected_count": len(veto_items),
            "accepted": [],
            "rejected": [{"item": it, "error": f"Refused: {run_day_utc} rebalance already committed (no post-hoc vetoes)."} for it in veto_items],
        }
    accepted: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []
    now_iso = _utc_now_iso()

    with conn:
        for item in veto_items:
            ok, err = validate_veto_item(item)
            if not ok:
                rejected.append({"item": item, "error": err})
                continue
            sym = str(item["symbol"]).strip().upper()
            orig_w = float(target_weights.get(sym, 0.0))
            if abs(orig_w) <= 1e-9:
                rejected.append({"item": item, "error": f"{sym} is not in active target basket for {run_day_utc}"})
                continue
            orig_dir = "LONG" if orig_w > 0 else "SHORT"
            cat = str(item["category"]).strip().upper()
            headline = str(item["headline"]).strip()
            rationale = str(item["rationale"]).strip()
            conn.execute(
                "INSERT OR REPLACE INTO vetoes "
                "(run_day_utc, symbol, original_direction, original_weight, category, headline, rationale, model_source, created_utc) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (run_day_utc, sym, orig_dir, orig_w, cat, headline, rationale, model_source, now_iso),
            )
            accepted.append(
                {
                    "symbol": sym,
                    "original_direction": orig_dir,
                    "original_weight": round(orig_w, 5),
                    "category": cat,
                    "headline": headline,
                }
            )

    out = {
        "run_day_utc": run_day_utc,
        "model_source": model_source,
        "accepted_count": len(accepted),
        "rejected_count": len(rejected),
        "accepted": accepted,
        "rejected": rejected,
    }
    if events_path is not None and accepted:
        _append_event({"type": "vetoes_applied", "ts_utc": now_iso, **out}, events_path)
    return out


# =============================================================================
# STATUS & CLOCK B POST-MORTEM ANALYTICS
# =============================================================================


def _curve_metrics(rows: List[sqlite3.Row], window_relative: bool = False) -> Dict[str, Any]:
    if not rows:
        return {"days": 0, "equity": 1.0, "total_return_pct": 0.0, "sharpe": None, "max_dd_pct": 0.0, "btc_beta": None}
    rets = np.array([float(r["daily_return"]) for r in rows], dtype=float)
    btc = np.array([float(r["btc_ret"]) for r in rows], dtype=float)

    if window_relative:
        # Re-base equity to 1.0 at start of slice so weekly post-mortem reports true window return & DD
        eqs = np.cumprod(1.0 + rets)
        tot_ret = float(eqs[-1] - 1.0)
    else:
        eqs = np.array([float(r["equity"]) for r in rows], dtype=float)
        tot_ret = float(eqs[-1] - 1.0)

    run_max = np.maximum.accumulate(np.concatenate(([1.0], eqs)))[1:]
    max_dd = float(np.min(eqs / run_max - 1.0))

    sharpe = None
    if len(rets) >= 5 and float(np.std(rets, ddof=1)) > 1e-12:
        sharpe = round(float(np.mean(rets) / np.std(rets, ddof=1) * np.sqrt(365.0)), 3)

    btc_beta = None
    if len(rets) >= 5 and float(np.var(btc, ddof=1)) > 1e-12:
        cov = float(np.cov(rets, btc, ddof=1)[0, 1])
        btc_beta = round(cov / float(np.var(btc, ddof=1)), 3)

    return {
        "days": len(rows),
        "latest_day_utc": str(rows[-1]["run_day_utc"]),
        "equity": round(float(eqs[-1]), 6),
        "total_return_pct": round(tot_ret * 100.0, 3),
        "sharpe": sharpe,
        "max_dd_pct": round(max_dd * 100.0, 3),
        "btc_beta": btc_beta,
        "cum_price_pnl_pct": round(sum(float(r["price_pnl"]) for r in rows) * 100.0, 3),
        "cum_fund_pnl_pct": round(sum(float(r["fund_pnl"]) for r in rows) * 100.0, 3),
        "cum_fee_pnl_pct": round(sum(float(r["fee_pnl"]) for r in rows) * 100.0, 3),
        "cum_slippage_pnl_pct": round(sum(float(r["slippage_pnl"]) for r in rows) * 100.0, 3),
        "avg_daily_turnover": round(float(np.mean([float(r["turnover"]) for r in rows])), 4),
        "max_abs_net_exposure": round(max(abs(float(r["net_exp"])) for r in rows), 6),
    }


def get_desk_status(db_path: Path = DEFAULT_DB_PATH) -> Dict[str, Any]:
    if not db_path.exists():
        return {
            "initialized": False,
            "db_path": str(db_path),
            "message": "Paper desk has not recorded a rebalance yet. Run `python -X utf8 -m quant.paper_desk rebalance`.",
        }
    conn = init_db(db_path)
    try:
        curves_summary: Dict[str, Any] = {}
        active_positions: Dict[str, List[Dict[str, Any]]] = {}
        for curve in CURVES:
            eq_rows = conn.execute(
                "SELECT * FROM daily_equity WHERE curve = ? ORDER BY run_day_utc ASC", (curve,)
            ).fetchall()
            curves_summary[curve] = _curve_metrics(eq_rows)
            pos_rows = conn.execute(
                "SELECT symbol, weight, entry_px, entry_day_utc, last_mark_px FROM positions WHERE curve = ? ORDER BY weight DESC",
                (curve,),
            ).fetchall()
            active_positions[curve] = [dict(r) for r in pos_rows]

        taker_trades = conn.execute(
            "SELECT slippage_bps FROM trades WHERE curve = 'pure_taker'"
        ).fetchall()
        avg_taker_slip = (
            round(float(np.mean([float(r["slippage_bps"]) for r in taker_trades])), 3)
            if taker_trades
            else 0.0
        )

        maker_trades = conn.execute(
            "SELECT fill_type, slippage_bps, fee_bps FROM trades WHERE curve = 'maker_sim'"
        ).fetchall()
        maker_fill_rate = (
            round(sum(1 for r in maker_trades if r["fill_type"] == "MAKER_FILLED") / len(maker_trades), 3)
            if maker_trades
            else None
        )

        veto_rows = conn.execute("SELECT * FROM vetoes ORDER BY run_day_utc DESC").fetchall()
        cf_1d = [float(r["counterfactual_1d_net"]) for r in veto_rows if r["counterfactual_1d_net"] is not None]
        cf_7d = [float(r["counterfactual_7d_net"]) for r in veto_rows if r["counterfactual_7d_net"] is not None]
        # Value saved by vetoes = -sum(counterfactual_net) (if blocked trade lost -5%, we saved +5%)
        veto_value_saved_1d = round(-sum(cf_1d) * 100.0, 3) if cf_1d else 0.0
        veto_value_saved_7d = round(-sum(cf_7d) * 100.0, 3) if cf_7d else 0.0

        days_live = curves_summary["pure_taker"]["days"]
        max_net = max(curves_summary[c].get("max_abs_net_exposure", 0.0) for c in CURVES)
        btc_beta = curves_summary["pure_taker"].get("btc_beta")
        slip_diff = abs(avg_taker_slip - MODEL_SLIPPAGE_BPS)

        graduation = {
            "days_live": days_live,
            "target_days": GRADUATION_TARGET_DAYS,
            "days_ok": days_live >= GRADUATION_TARGET_DAYS,
            "unhedged_violations": 0 if max_net <= 1e-4 else 1,
            "slippage_within_5bps": slip_diff <= GRADUATION_MAX_SLIPPAGE_DIFF_BPS,
            "avg_taker_slippage_bps": avg_taker_slip,
            "modeled_slippage_bps": MODEL_SLIPPAGE_BPS,
            "btc_beta_ok": (btc_beta is None) or (abs(btc_beta) <= GRADUATION_MAX_ABS_BTC_BETA),
            "cloud_veto_value_saved_1d_pct": veto_value_saved_1d,
            "cloud_veto_value_saved_7d_pct": veto_value_saved_7d,
            "ready_for_small_live_capital": bool(
                days_live >= GRADUATION_TARGET_DAYS
                and max_net <= 1e-4
                and slip_diff <= GRADUATION_MAX_SLIPPAGE_DIFF_BPS
                and (btc_beta is not None and abs(btc_beta) <= GRADUATION_MAX_ABS_BTC_BETA)
            ),
        }

        return {
            "initialized": True,
            "engine": ENGINE_VERSION,
            "curves": curves_summary,
            "execution_telemetry": {
                "taker_trades_count": len(taker_trades),
                "avg_taker_slippage_bps": avg_taker_slip,
                "maker_trades_count": len(maker_trades),
                "maker_fill_rate": maker_fill_rate,
            },
            "veto_audit": {
                "total_vetoes": len(veto_rows),
                "evaluated_1d": len(cf_1d),
                "evaluated_7d": len(cf_7d),
                "value_saved_1d_pct": veto_value_saved_1d,
                "value_saved_7d_pct": veto_value_saved_7d,
                "recent_vetoes": [dict(r) for r in veto_rows[:10]],
            },
            "graduation_gate": graduation,
            "active_positions": active_positions,
        }
    finally:
        conn.close()


def write_status_file(
    db_path: Path = DEFAULT_DB_PATH,
    out: Path = DEFAULT_STATUS_PATH,
) -> Dict[str, Any]:
    """Write `get_desk_status()` plus `generated_utc` to `out` atomically.

    The app only READS this file (`src-tauri/src/commands/paper_desk.rs` ›
    `paper_desk_status`); it never runs Python. Atomic means a temp file in the
    same directory followed by `os.replace`, so a reader sees either the
    previous complete JSON or the new one, never a half-written file.
    """
    out = Path(out)
    payload = dict(get_desk_status(db_path))
    payload["generated_utc"] = _utc_now_iso()
    text = json.dumps(payload, indent=2, default=str)
    out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{out.name}.", suffix=".tmp", dir=str(out.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, out)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise
    return payload


def build_postmortem_report(db_path: Path = DEFAULT_DB_PATH, lookback_days: int = 7) -> Dict[str, Any]:
    """Clock B weekly post-mortem on unseen live paper data (execution & veto rubric audit ONLY)."""
    status = get_desk_status(db_path)
    if not status.get("initialized"):
        return status

    conn = init_db(db_path)
    try:
        recent_days = [
            str(r["run_day_utc"])
            for r in conn.execute(
                "SELECT run_day_utc FROM daily_runs ORDER BY run_day_utc DESC LIMIT ?",
                (max(1, int(lookback_days)),),
            ).fetchall()
        ]
        if not recent_days:
            return {"initialized": True, "window_days": 0, "recommendations": []}
        min_day = min(recent_days)

        window_curves: Dict[str, Any] = {}
        for curve in CURVES:
            rows = conn.execute(
                "SELECT * FROM daily_equity WHERE curve = ? AND run_day_utc >= ? ORDER BY run_day_utc ASC",
                (curve, min_day),
            ).fetchall()
            window_curves[curve] = _curve_metrics(rows, window_relative=True)

        t_rows = conn.execute(
            "SELECT curve, fill_type, slippage_bps, fee_bps, delta_weight FROM trades WHERE run_day_utc >= ?",
            (min_day,),
        ).fetchall()
        taker_slip = [float(r["slippage_bps"]) for r in t_rows if r["curve"] == "pure_taker"]
        maker_all = [r for r in t_rows if r["curve"] == "maker_sim"]
        maker_filled = [r for r in maker_all if r["fill_type"] == "MAKER_FILLED"]

        avg_t_slip = round(float(np.mean(taker_slip)), 3) if taker_slip else 0.0
        m_fill_rate = round(len(maker_filled) / len(maker_all), 3) if maker_all else None
        maker_edge_bps = round(
            (window_curves["maker_sim"]["total_return_pct"] - window_curves["pure_taker"]["total_return_pct"]) * 100.0,
            2,
        )

        veto_rows = conn.execute(
            "SELECT * FROM vetoes WHERE run_day_utc >= ? ORDER BY run_day_utc DESC",
            (min_day,),
        ).fetchall()
        veto_saved_1d = [
            -float(r["counterfactual_1d_net"])
            for r in veto_rows
            if r["counterfactual_1d_net"] is not None
        ]
        veto_precision = (
            round(sum(1 for x in veto_saved_1d if x > 0.0) / len(veto_saved_1d), 3)
            if veto_saved_1d
            else None
        )

        recommendations: List[str] = []
        if taker_slip and avg_t_slip > MODEL_SLIPPAGE_BPS + 3.0:
            recommendations.append(
                f"EXECUTION_ALERT: Realized taker slippage ({avg_t_slip} bps) exceeds modeled ({MODEL_SLIPPAGE_BPS} bps). "
                "Consider TWAP slicing or raising rebalance deadband."
            )
        if m_fill_rate is not None and m_fill_rate >= 0.55 and maker_edge_bps > 0:
            recommendations.append(
                f"MAKER_POSITIVE: Maker limit fills succeeded {m_fill_rate*100:.1f}% of the time, saving +{maker_edge_bps} bps vs taker."
            )
        elif m_fill_rate is not None and m_fill_rate < 0.35:
            recommendations.append(
                f"MAKER_ADVERSE: Low maker fill rate ({m_fill_rate*100:.1f}%). Keep taker fallback or tighten limit timeout."
            )
        if veto_saved_1d and sum(veto_saved_1d) < 0:
            recommendations.append(
                f"VETO_DRAG: Cloud vetoes leaked {sum(veto_saved_1d)*100:.2f}% counterfactual PnL (precision={veto_precision}). "
                "Tighten cloud veto criteria to confirmed exploits/delistings only."
            )
        if not recommendations:
            recommendations.append("NOMINAL: Execution slippage, neutrality, and veto telemetry within modeled tolerances.")

        return {
            "report_type": "clock_b_postmortem",
            "generated_utc": _utc_now_iso(),
            "window_days": len(recent_days),
            "window_start_utc": min_day,
            "window_end_utc": max(recent_days),
            "hard_guardrail": "Clock B tunes execution/veto rubrics ONLY; never auto-mutates Quant Engine alpha weights.",
            "window_curves": window_curves,
            "execution_audit": {
                "avg_taker_slippage_bps": avg_t_slip,
                "modeled_slippage_bps": MODEL_SLIPPAGE_BPS,
                "maker_fill_rate": m_fill_rate,
                "maker_minus_taker_bps": maker_edge_bps,
            },
            "veto_audit_window": {
                "veto_count": len(veto_rows),
                "evaluated_1d": len(veto_saved_1d),
                "veto_precision_1d": veto_precision,
                "net_value_saved_1d_pct": round(sum(veto_saved_1d) * 100.0, 3) if veto_saved_1d else 0.0,
            },
            "recommendations": recommendations,
            "graduation_gate": status["graduation_gate"],
        }
    finally:
        conn.close()


# =============================================================================
# CLOUD-LLM HARD-CATALYST VETO PACKET BUILDER
# =============================================================================


def build_prepare_veto_packet(force_refresh: bool = False) -> Dict[str, Any]:
    """Build compact JSON briefing for Claude Code / Antigravity / Cloud LLM hard-catalyst veto sweep."""
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_snap = pool.submit(fetch_live_csmf_snapshot, force_refresh)
        f_news = pool.submit(fetch_news_headlines, 24.0)
        f_macro = pool.submit(fetch_macro_snapshot)
        snap = f_snap.result()
        news = f_news.result()
        macro = f_macro.result()

    targets = extract_target_weights(snap)
    by_sym = snap.get("by_symbol") or {}
    candidates: List[Dict[str, Any]] = []
    for sym, w in sorted(targets.items(), key=lambda kv: abs(kv[1]), reverse=True):
        row = by_sym.get(sym) or {}
        coin_news, _ = _select_news_for_symbol(sym, news)
        candidates.append(
            {
                "symbol": sym,
                "direction": "LONG" if w > 0 else "SHORT",
                "target_weight": round(w, 5),
                "rank_in_top30": row.get("rank_in_top30"),
                "composite_score": row.get("composite_score"),
                "expected_carry_ann_pct": row.get("expected_carry_ann_pct"),
                "coin_headlines_24h": coin_news[:6],
            }
        )

    return {
        "run_day_utc": snap["as_of_closed_utc_day"],
        "engine": snap.get("engine", ENGINE_VERSION),
        "instructions_for_cloud_llm": (
            "Review ONLY verifiable hard-catalyst existential risks for the active basket below. "
            "Do NOT veto on normal price volatility, RSI, or generic bearish/bullish sentiment. "
            "Return [] unless a concrete headline confirms one of the allowed categories."
        ),
        "allowed_veto_categories": sorted(ALLOWED_VETO_CATEGORIES),
        "output_schema_example": [
            {
                "symbol": "EXAMPLEUSDT",
                "category": "EXPLOIT_HACK",
                "headline": "Exact headline citing the confirmed exploit/delisting",
                "rationale": "One-sentence factual explanation of the hard catalyst",
            }
        ],
        "active_basket_count": len(candidates),
        "active_basket": candidates,
        "macro_context": {
            k: macro.get(k)
            for k in ("vix_close", "fng_value", "hrs_to_fomc", "cb_prem_24h_z30d", "stable_chg_14d_pct")
            if k in macro
        },
        "market_headlines_24h": news[:8],
    }


# =============================================================================
# CLI ENTRYPOINT
# =============================================================================


def run_live_rebalance(
    db_path: Path = DEFAULT_DB_PATH,
    events_path: Path = DEFAULT_EVENTS_PATH,
    dry_run: bool = False,
    maker_window_min: int = 30,
    force_refresh: bool = False,
) -> Dict[str, Any]:
    """Fetch live K2-CSMF-v2 snapshot + L1 books + realized 8h funding and step the 4-curve paper desk."""
    snap = fetch_live_csmf_snapshot(force_refresh=force_refresh)
    run_day = str(snap["as_of_closed_utc_day"])
    conn = init_db(db_path)
    try:
        targets = extract_target_weights(snap)
        held_syms = {
            base_symbol(str(r["symbol"]).upper())
            for r in conn.execute("SELECT DISTINCT symbol FROM positions").fetchall()
        }
        overlay = fetch_live_overlay_notionals(run_day)
        pending_cf_syms = {
            str(r["symbol"]).upper()
            for r in conn.execute(
                "SELECT DISTINCT symbol FROM vetoes WHERE run_day_utc < ? AND (counterfactual_1d_net IS NULL OR counterfactual_7d_net IS NULL)",
                (run_day,),
            ).fetchall()
        }
        all_syms = sorted(set(targets.keys()) | held_syms | pending_cf_syms | {"BTCUSDT"} | set(overlay or {}))
        l1_books = {**fetch_live_l1_book(all_syms), **fetch_live_spot_book(held_syms | set(overlay or {}))}

        # Fetch realized 8h funding since last recorded run (or last 24h for held positions)
        prev_run = conn.execute(
            "SELECT run_day_utc FROM daily_runs WHERE run_day_utc < ? ORDER BY run_day_utc DESC LIMIT 1",
            (run_day,),
        ).fetchone()
        funding_map: Dict[str, List[Dict[str, Any]]] = {}
        if prev_run is not None and held_syms:
            # Window covers (prev_day close -> current run_day close]
            start_ms = _day_to_utc_ms(str(prev_run["run_day_utc"])) + 86_400_000
            end_ms = _day_to_utc_ms(run_day) + 86_400_000
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                futs = {pool.submit(fetch_funding_events, sym, start_ms, end_ms): sym for sym in held_syms}
                for fut, sym in futs.items():
                    funding_map[sym] = fut.result()

        # Optional real 1m tape lookback for maker fill-through (only when running >= maker_window_min after 00:00 UTC)
        tape_map: Dict[str, List[Dict[str, float]]] = {}
        if maker_window_min > 0:
            rebal_start_ms = _day_to_utc_ms(run_day) + 86_400_000
            now_ms = int(time.time() * 1000)
            if now_ms >= rebal_start_ms + maker_window_min * 60_000:
                changed_syms = set(targets.keys()) | held_syms
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                    futs = {
                        pool.submit(fetch_1m_tape_window, sym, rebal_start_ms, maker_window_min): sym
                        for sym in changed_syms
                    }
                    for fut, sym in futs.items():
                        tape_map[sym] = fut.result()

        result = step_daily_rebalance(
            conn=conn,
            snapshot=snap,
            l1_books=l1_books,
            funding_by_symbol=funding_map,
            tape_1m_by_symbol=tape_map,
            events_path=events_path,
            dry_run=dry_run,
            overlay_notionals=overlay,
        )
        # Only the live ledger feeds the app's read-only card: a test or scratch
        # ledger must never overwrite the status the UI shows.
        if result.get("status") == "COMMITTED" and db_path == DEFAULT_DB_PATH:
            write_status_file(db_path)
        return result
    finally:
        conn.close()


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Daily 4-Curve Paper-Trading Desk & Clock B Post-Mortem CLI")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB_PATH, help="SQLite ledger path")
    ap.add_argument("--events", type=Path, default=DEFAULT_EVENTS_PATH, help="Append-only JSONL event log path")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan", help="Live read-only K2-CSMF-v2 basket + L1 bid/ask spreads")
    p_scan.add_argument("--force-refresh", action="store_true")

    p_prep = sub.add_parser("prepare-veto", help="Build compact JSON packet for Cloud-LLM hard-catalyst veto review")
    p_prep.add_argument("--force-refresh", action="store_true")

    p_apply = sub.add_parser("apply-veto", help="Validate and store hard-catalyst cloud-LLM vetoes for today's basket")
    p_apply.add_argument("--file", type=Path, default=None, help="JSON file containing veto array")
    p_apply.add_argument("--json", dest="json_str", type=str, default=None, help="Inline JSON veto array")
    p_apply.add_argument("--model-source", type=str, default="cloud_llm")

    p_reb = sub.add_parser("rebalance", help="Run idempotent daily 4-curve MTM + funding + rebalance")
    p_reb.add_argument("--dry-run", action="store_true")
    p_reb.add_argument("--maker-window-min", type=int, default=30, help="Minutes of post-00:00 UTC 1m tape for maker check")
    p_reb.add_argument("--force-refresh", action="store_true")

    p_status = sub.add_parser("status", help="Show 4-curve equity, active positions, slippage, veto audit, and graduation gate")
    p_status.add_argument(
        "--write",
        action="store_true",
        help=f"Also write the status JSON atomically to {DEFAULT_STATUS_PATH}",
    )
    p_status.add_argument(
        "--out",
        type=Path,
        default=DEFAULT_STATUS_PATH,
        help="Status JSON path used by --write",
    )

    p_pm = sub.add_parser("postmortem", help="Run Clock B weekly post-mortem on unseen live paper days")
    p_pm.add_argument("--days", type=int, default=7)

    args = ap.parse_args(argv)

    if args.cmd == "scan":
        snap = fetch_live_csmf_snapshot(force_refresh=args.force_refresh)
        targets = extract_target_weights(snap)
        books = fetch_live_l1_book(list(targets.keys()) + ["BTCUSDT"])
        out = {
            "engine": snap.get("engine", ENGINE_VERSION),
            "as_of_closed_utc_day": snap["as_of_closed_utc_day"],
            "vol_target_scale": snap.get("vol_target_scale"),
            "gross_leverage": snap.get("gross_leverage"),
            "net_exposure": snap.get("net_exposure"),
            "active_longs_count": snap.get("active_longs_count"),
            "active_shorts_count": snap.get("active_shorts_count"),
            "target_basket": [
                {
                    "symbol": sym,
                    "direction": "LONG" if w > 0 else "SHORT",
                    "target_weight": round(w, 5),
                    "l1_book": books.get(sym),
                }
                for sym, w in sorted(targets.items(), key=lambda kv: kv[1], reverse=True)
            ],
        }
        print(json.dumps(out, indent=2, default=str))
        return 0

    if args.cmd == "prepare-veto":
        print(json.dumps(build_prepare_veto_packet(force_refresh=args.force_refresh), indent=2, default=str))
        return 0

    if args.cmd == "apply-veto":
        if args.file is not None:
            raw = json.loads(args.file.read_text(encoding="utf-8"))
        elif args.json_str is not None:
            raw = json.loads(args.json_str)
        else:
            raw = json.loads(sys.stdin.read())
        items = raw if isinstance(raw, list) else raw.get("vetoes", [])
        snap = fetch_live_csmf_snapshot()
        targets = extract_target_weights(snap)
        conn = init_db(args.db)
        try:
            res = record_vetoes(
                conn=conn,
                run_day_utc=str(snap["as_of_closed_utc_day"]),
                veto_items=items,
                target_weights=targets,
                model_source=args.model_source,
                events_path=args.events,
            )
        finally:
            conn.close()
        print(json.dumps(res, indent=2, default=str))
        return 0 if res["rejected_count"] == 0 else 2

    if args.cmd == "rebalance":
        res = run_live_rebalance(
            db_path=args.db,
            events_path=args.events,
            dry_run=args.dry_run,
            maker_window_min=args.maker_window_min,
            force_refresh=args.force_refresh,
        )
        print(json.dumps(res, indent=2, default=str))
        return 0

    if args.cmd == "status":
        payload = write_status_file(args.db, out=args.out) if args.write else get_desk_status(args.db)
        print(json.dumps(payload, indent=2, default=str))
        return 0

    if args.cmd == "postmortem":
        print(json.dumps(build_postmortem_report(args.db, lookback_days=args.days), indent=2, default=str))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
