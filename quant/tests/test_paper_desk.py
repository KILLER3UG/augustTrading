"""Unit tests for the Daily Live 4-Curve Paper-Trading Desk & Clock B Post-Mortem."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

import pytest

from quant import paper_desk as pd_mod


def _make_snapshot(day: str, weights: Dict[str, float], prices: Dict[str, float]) -> Dict[str, Any]:
    ranked = []
    longs = []
    shorts = []
    for sym, w in weights.items():
        row = {
            "symbol": sym,
            "target_weight": w,
            "close": prices[sym],
            "direction": "LONG" if w > 0 else ("SHORT" if w < 0 else "FLAT"),
            "composite_score": 0.8 if w > 0 else -0.8,
            "rank_in_top30": 1,
        }
        ranked.append(row)
        if w > 0:
            longs.append(row)
        elif w < 0:
            shorts.append(row)
    return {
        "engine": "K2-CSMF-v2",
        "as_of_closed_utc_day": day,
        "bar_close_utc": f"{day} 23:59:59+00:00",
        "vol_target_scale": 1.0,
        "gross_leverage": sum(abs(v) for v in weights.values()),
        "net_exposure": sum(weights.values()),
        "top_longs": longs,
        "top_shorts": shorts,
        "ranked_universe": ranked,
        "by_symbol": {r["symbol"]: r for r in ranked},
    }


def _make_books(prices: Dict[str, float], half_spread_bps: float = 2.0) -> Dict[str, Dict[str, float]]:
    out: Dict[str, Dict[str, float]] = {}
    for sym, px in prices.items():
        hs = px * (half_spread_bps / 10000.0)
        out[sym] = {
            "best_bid": px - hs,
            "best_ask": px + hs,
            "mid_px": px,
            "spread_bps": round(2.0 * half_spread_bps, 3),
            "mark_px": px,
        }
    return out


def test_hard_catalyst_veto_whitelist_blocks_vague_sentiment() -> None:
    ok_bad, err_bad = pd_mod.validate_veto_item(
        {
            "symbol": "SOLUSDT",
            "category": "BEARISH_SENTIMENT",
            "headline": "Traders feel cautious on SOL today",
            "rationale": "RSI looks overbought on 1h chart",
        }
    )
    assert not ok_bad
    assert "Rejected non-hard-catalyst" in (err_bad or "")

    ok_good, err_good = pd_mod.validate_veto_item(
        {
            "symbol": "SOLUSDT",
            "category": "EXPLOIT_HACK",
            "headline": "Confirmed $50M bridge exploit halts deposits",
            "rationale": "Verified on-chain exploit confirmed by protocol team.",
        }
    )
    assert ok_good and err_good is None


def test_apply_vetoes_preserves_strict_dollar_neutrality() -> None:
    base = {
        "AAAUSDT": 0.15,
        "BBBUSDT": 0.15,
        "CCCUSDT": 0.20,
        "DDDUSDT": -0.20,
        "EEEUSDT": -0.15,
        "FFFUSDT": -0.15,
    }
    # Veto 1 long -> remaining 2 longs re-normalize to +0.50, shorts stay -0.50 -> net 0.0
    adj = pd_mod.apply_vetoes_dollar_neutral(base, ["AAAUSDT"])
    assert "AAAUSDT" not in adj
    assert abs(sum(adj.values())) < 1e-6
    assert abs(sum(v for v in adj.values() if v > 0) - 0.50) < 1e-5
    assert abs(sum(-v for v in adj.values() if v < 0) - 0.50) < 1e-5

    # Veto 2 longs -> only 1 long left (< min 2) -> flatten entire basket so never unhedged!
    flat = pd_mod.apply_vetoes_dollar_neutral(base, ["AAAUSDT", "BBBUSDT"])
    assert flat == {}


def test_maker_fill_through_is_strictly_hostile() -> None:
    book = {"best_bid": 99.98, "best_ask": 100.02, "mid_px": 100.00}

    # Buy order posts at best_bid=99.98. Bar touches 99.98 exactly -> NOT filled (strict <)
    touch_only = [{"open": 100.0, "high": 100.1, "low": 99.98, "close": 100.05}]
    res_unfilled = pd_mod.simulate_execution_fill(+0.10, book, curve="maker_sim", tape_1m=touch_only)
    assert res_unfilled["fill_type"] == "MAKER_FALLBACK_TAKER"
    assert res_unfilled["fee_bps"] == pd_mod.TAKER_FEE_BPS
    assert res_unfilled["slippage_bps"] > 0.0

    # Bar trades strictly through 99.98 (low=99.95) -> FILLED at maker fee & negative slippage (spread capture!)
    traded_through = [{"open": 100.0, "high": 100.05, "low": 99.95, "close": 100.02}]
    res_filled = pd_mod.simulate_execution_fill(+0.10, book, curve="maker_sim", tape_1m=traded_through)
    assert res_filled["fill_type"] == "MAKER_FILLED"
    assert res_filled["fee_bps"] == pd_mod.MAKER_FEE_BPS
    assert res_filled["slippage_bps"] < 0.0

    # Late catch-up run (L1 mid drifted to 105.0 while 00:00 tape opened at 100.0 and rallied straight up):
    # Must anchor passive limit to tape_open=100.0 (NOT 105.0!), so buy does NOT falsely fill!
    drifted_book = {"best_bid": 104.98, "best_ask": 105.02, "mid_px": 105.00}
    rallied_tape = [{"open": 100.0, "high": 101.0, "low": 100.0, "close": 100.8}]
    res_late = pd_mod.simulate_execution_fill(+0.10, drifted_book, curve="maker_sim", tape_1m=rallied_tape)
    assert res_late["fill_type"] == "MAKER_FALLBACK_TAKER"
    assert res_late["slippage_bps"] > 50.0  # paid +0.8% rally + half-spread!


def test_multiday_3curve_rebalance_funding_idempotency_and_veto_counterfactual(tmp_path: Path) -> None:
    db = tmp_path / "paper_desk.sqlite"
    ev = tmp_path / "events.jsonl"
    conn = pd_mod.init_db(db)

    base_w = {
        "AAAUSDT": 0.15,
        "BBBUSDT": 0.15,
        "CCCUSDT": 0.20,
        "DDDUSDT": -0.20,
        "EEEUSDT": -0.15,
        "FFFUSDT": -0.15,
    }
    px_d1 = {"AAAUSDT": 100.0, "BBBUSDT": 50.0, "CCCUSDT": 10.0, "DDDUSDT": 20.0, "EEEUSDT": 40.0, "FFFUSDT": 80.0, "BTCUSDT": 90000.0}
    snap_d1 = _make_snapshot("2026-12-20", base_w, px_d1)

    # Record a confirmed exploit veto on AAAUSDT before Day 1 rebalance
    v_res = pd_mod.record_vetoes(
        conn,
        "2026-12-20",
        [
            {
                "symbol": "AAAUSDT",
                "category": "EXPLOIT_HACK",
                "headline": "AAA protocol suffers confirmed $40M exploit",
                "rationale": "Confirmed active drain on mainnet contract.",
            }
        ],
        target_weights=base_w,
        model_source="claude_code",
        events_path=ev,
    )
    assert v_res["accepted_count"] == 1 and v_res["rejected_count"] == 0

    # Provide favorable maker fill-through tape for all buys/sells on Day 1
    books_d1 = _make_books(px_d1, half_spread_bps=2.0)
    tape_d1 = {
        sym: [{"open": b["mid_px"], "high": b["best_ask"] * 1.005, "low": b["best_bid"] * 0.995, "close": b["mid_px"]}]
        for sym, b in books_d1.items()
    }

    r1 = pd_mod.step_daily_rebalance(conn, snap_d1, books_d1, tape_1m_by_symbol=tape_d1, events_path=ev)
    assert r1["status"] == "COMMITTED"
    # Maker beat pure_taker on Day 1 entry friction (2 bps + spread capture vs 5 bps + spread crossing)
    assert r1["curves"]["maker_sim"]["equity"] > r1["curves"]["pure_taker"]["equity"]
    # All 4 curves strictly dollar-neutral
    for c in pd_mod.CURVES:
        assert abs(r1["curves"][c]["net_exposure"]) < 1e-5

    # Re-running Day 1 is strictly idempotent
    r1_dup = pd_mod.step_daily_rebalance(conn, snap_d1, books_d1, events_path=ev)
    assert r1_dup["status"] == "ALREADY_RECORDED"

    # Day 2: AAAUSDT crashes -25% (so our veto saved huge money!), shorts pay us positive funding (+0.001)
    px_d2 = dict(px_d1)
    px_d2["AAAUSDT"] = 75.0  # -25% crash!
    px_d2["BTCUSDT"] = 91800.0  # +2% BTC move
    snap_d2 = _make_snapshot("2026-12-21", base_w, px_d2)
    books_d2 = _make_books(px_d2, half_spread_bps=2.0)
    fund_d2 = {
        "DDDUSDT": [{"funding_time_ms": 1, "funding_rate": 0.001}],  # short receives +0.20 * 0.001 = +0.0002
    }

    r2 = pd_mod.step_daily_rebalance(conn, snap_d2, books_d2, funding_by_symbol=fund_d2, events_path=ev)
    assert r2["status"] == "COMMITTED"
    assert r2["counterfactuals_updated"] == 1
    # cloud_veto dodged the -25% AAAUSDT crash, so it cleanly outperforms pure_taker!
    assert r2["curves"]["cloud_veto"]["equity"] > r2["curves"]["pure_taker"]["equity"]
    # Funding was properly accrued on short DDDUSDT
    assert r2["curves"]["pure_taker"]["fund_pnl_pct"] > 0.0

    conn.close()

    # Check status & Clock B postmortem
    status = pd_mod.get_desk_status(db)
    assert status["initialized"] is True
    assert status["curves"]["pure_taker"]["days"] == 2
    assert status["veto_audit"]["value_saved_1d_pct"] > 3.0  # 0.15 * 25% = 3.75% saved!
    assert status["graduation_gate"]["unhedged_violations"] == 0
    assert status["graduation_gate"]["ready_for_small_live_capital"] is False  # only 2/60 days

    pm = pd_mod.build_postmortem_report(db, lookback_days=7)
    assert pm["report_type"] == "clock_b_postmortem"
    assert pm["veto_audit_window"]["veto_precision_1d"] == 1.0
    assert pm["execution_audit"]["maker_fill_rate"] == 1.0

    # Correction-becomes-check: post-hoc vetoes on an already-committed day MUST be refused
    conn2 = pd_mod.init_db(db)
    post_hoc = pd_mod.record_vetoes(
        conn2,
        "2026-12-20",
        [
            {
                "symbol": "BBBUSDT",
                "category": "EXPLOIT_HACK",
                "headline": "Late post-hoc headline",
                "rationale": "Attempting to rewrite history after rebalance.",
            }
        ],
        target_weights=base_w,
    )
    conn2.close()
    assert post_hoc["accepted_count"] == 0 and post_hoc["rejected_count"] == 1

    # Correction-becomes-check: 1-day postmortem window reports Day 2 window return, NOT cumulative Day1+Day2!
    pm_1d = pd_mod.build_postmortem_report(db, lookback_days=1)
    assert pm_1d["window_days"] == 1
    assert abs(pm_1d["window_curves"]["pure_taker"]["total_return_pct"] - r2["curves"]["pure_taker"]["daily_return_pct"]) < 1e-3


def test_overlay_uses_only_idle_cash_and_stays_hedged() -> None:
    core = {"AAAUSDT": 0.3, "BBBUSDT": -0.3}
    t = pd_mod.build_overlay_targets(core, {"SOLUSDT": 0.10, "ETHUSDT": 0.40}, {})
    assert t["SOLUSDT:SPOT"] == pytest.approx(0.04) and t["SOLUSDT:CARRY"] == pytest.approx(-0.04)
    assert abs(sum(t.values())) < 1e-9
    assert sum(abs(w) for w in t.values()) <= 1.0 + 1e-9
    # A fully invested core leaves no cash for the overlay.
    assert set(pd_mod.build_overlay_targets({"A": 0.5, "B": -0.5}, {"SOLUSDT": 0.5}, {})) == {"A", "B"}
    # Feed down: hold the pairs, but give cash back when the core needs it.
    held = {"SOLUSDT:SPOT": 0.2, "SOLUSDT:CARRY": -0.2}
    assert pd_mod.build_overlay_targets(core, None, held)["SOLUSDT:SPOT"] == pytest.approx(0.2)
    squeezed = pd_mod.build_overlay_targets({"A": 0.4, "B": -0.4}, None, held)
    assert squeezed["SOLUSDT:SPOT"] == pytest.approx(0.1) and squeezed["SOLUSDT:CARRY"] == pytest.approx(-0.1)


def test_v3_overlay_curve_joins_a_desk_that_already_has_a_3_curve_day(tmp_path: Path) -> None:
    """The live ledger's day 1 has no v3_overlay rows: the curve must start at 1.0 on its first day."""
    conn = pd_mod.init_db(tmp_path / "d.sqlite")
    core = {"AAAUSDT": 0.2, "BBBUSDT": -0.2}
    px = {"AAAUSDT": 100.0, "BBBUSDT": 50.0, "SOLUSDT": 200.0, "BTCUSDT": 90000.0}

    def books(p: Dict[str, float], spot_sol: float) -> Dict[str, Dict[str, float]]:
        return {**_make_books(p), "SOLUSDT:SPOT": _make_books({"S": spot_sol})["S"]}

    pd_mod.step_daily_rebalance(conn, _make_snapshot("2026-12-20", core, px), _make_books(px), events_path=None)
    with conn:
        for table in ("daily_equity", "positions", "trades"):
            conn.execute(f"DELETE FROM {table} WHERE curve = 'v3_overlay'")

    d2 = pd_mod.step_daily_rebalance(
        conn, _make_snapshot("2026-12-21", core, px), books(px, 200.0), events_path=None,
        overlay_notionals={"SOLUSDT": 0.5, "NOSPOTUSDT": 0.2},
    )["curves"]["v3_overlay"]
    legs = {t["symbol"]: t for t in d2["trades"]}
    assert legs["SOLUSDT:SPOT"]["delta_weight"] == pytest.approx(0.3)
    assert legs["SOLUSDT:CARRY"]["delta_weight"] == pytest.approx(-0.3)
    assert legs["SOLUSDT:SPOT"]["fee_bps"] == pd_mod.SPOT_TAKER_FEE_BPS
    assert not any(s.startswith("NOSPOT") for s in legs)  # no spot book: neither leg opens
    assert abs(d2["net_exposure"]) < 1e-9 and d2["gross_leverage"] <= 1.0 + 1e-9

    # SOL +10% on both markets and +0.1% funding: price cancels, only the short perp collects funding.
    px3 = {**px, "SOLUSDT": 220.0}
    d3 = pd_mod.step_daily_rebalance(
        conn, _make_snapshot("2026-12-22", core, px3), books(px3, 220.0), events_path=None,
        funding_by_symbol={"SOLUSDT": [{"funding_time_ms": 1, "funding_rate": 0.001}]},
        overlay_notionals=None,
    )["curves"]
    assert d3["v3_overlay"]["price_pnl_pct"] == pytest.approx(0.0, abs=1e-6)
    assert d3["v3_overlay"]["fund_pnl_pct"] == pytest.approx(0.3 * 0.001 * 100.0, abs=1e-6)
    assert d3["v3_overlay"]["trades_count"] == 0  # overlay feed missing: the hedged pair is held
    assert d3["pure_taker"]["fund_pnl_pct"] == 0.0

    # Spot feed down while SOL rallies: marking only the perp leg would book a loss that isn't there.
    px4 = {**px, "SOLUSDT": 260.0}
    d4 = pd_mod.step_daily_rebalance(
        conn, _make_snapshot("2026-12-23", core, px4), _make_books(px4), events_path=None, overlay_notionals=None,
    )["curves"]
    assert d4["v3_overlay"]["price_pnl_pct"] == pytest.approx(0.0, abs=1e-6)
    conn.close()


def test_write_status_file_is_atomic_and_carries_generated_utc(tmp_path: Path) -> None:
    db = tmp_path / "paper_desk.sqlite"
    out = tmp_path / "nested" / "paper_desk_status.json"

    # No ledger yet: the status still serializes (initialized False), never a traceback.
    first = pd_mod.write_status_file(db, out=out)
    assert first["initialized"] is False
    written = json.loads(out.read_text(encoding="utf-8"))
    assert written["initialized"] is False
    assert written["generated_utc"] == first["generated_utc"]
    assert written["generated_utc"].endswith("Z")

    # One committed day: the file carries every curve plus the graduation gate.
    conn = pd_mod.init_db(db)
    w = {"AAAUSDT": 0.2, "BBBUSDT": -0.2}
    px = {"AAAUSDT": 100.0, "BBBUSDT": 50.0, "BTCUSDT": 90000.0}
    pd_mod.step_daily_rebalance(conn, _make_snapshot("2026-12-20", w, px), _make_books(px), events_path=None)
    conn.close()

    second = pd_mod.write_status_file(db, out=out)
    data = json.loads(out.read_text(encoding="utf-8"))
    assert data["initialized"] is True
    assert set(data["curves"].keys()) == set(pd_mod.CURVES)
    assert data["curves"]["pure_taker"]["days"] == 1
    assert data["graduation_gate"]["days_live"] == 1
    assert data["graduation_gate"]["target_days"] == pd_mod.GRADUATION_TARGET_DAYS
    assert data["generated_utc"] == second["generated_utc"]

    # Atomic: the temp file is replaced, never left behind beside the target.
    leftovers = [p.name for p in out.parent.iterdir() if p.name != out.name]
    assert leftovers == []


def test_status_write_flag_writes_the_file_and_prints_the_same_payload(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    db = tmp_path / "paper_desk.sqlite"
    out = tmp_path / "status.json"

    # Without --write nothing is written.
    assert pd_mod.main(["--db", str(db), "status"]) == 0
    assert not out.exists()
    no_write_printed = json.loads(capsys.readouterr().out)
    assert no_write_printed["initialized"] is False

    assert pd_mod.main(["--db", str(db), "status", "--write", "--out", str(out)]) == 0
    printed = json.loads(capsys.readouterr().out)
    on_disk = json.loads(out.read_text(encoding="utf-8"))
    assert on_disk == printed
    assert on_disk["initialized"] is False
    assert on_disk["generated_utc"].endswith("Z")


def test_run_live_rebalance_writes_status_only_for_the_live_ledger(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Only a COMMITTED rebalance on DEFAULT_DB_PATH refreshes the app's status file."""
    weights = {"AAAUSDT": 0.2, "BBBUSDT": -0.2}
    prices = {"AAAUSDT": 100.0, "BBBUSDT": 50.0, "BTCUSDT": 90000.0}
    writes: list = []

    monkeypatch.setattr(pd_mod, "fetch_live_csmf_snapshot", lambda force_refresh=False: _make_snapshot("2026-12-20", weights, prices))
    monkeypatch.setattr(pd_mod, "fetch_live_overlay_notionals", lambda run_day: {})
    monkeypatch.setattr(pd_mod, "fetch_live_l1_book", lambda symbols: _make_books(prices))
    monkeypatch.setattr(pd_mod, "fetch_live_spot_book", lambda symbols: {})
    monkeypatch.setattr(pd_mod, "write_status_file", lambda db_path, out=None: writes.append(db_path) or {})

    scratch_db = tmp_path / "scratch.sqlite"
    live_db = tmp_path / "live.sqlite"
    monkeypatch.setattr(pd_mod, "DEFAULT_DB_PATH", live_db)

    # A scratch ledger commits, but must NOT touch the status the UI shows.
    r_scratch = pd_mod.run_live_rebalance(db_path=scratch_db, events_path=None, maker_window_min=0)
    assert r_scratch["status"] == "COMMITTED"
    assert writes == []

    # A dry run on the live ledger has nothing committed, so still nothing written.
    r_dry = pd_mod.run_live_rebalance(db_path=live_db, events_path=None, maker_window_min=0, dry_run=True)
    assert r_dry["status"] == "DRY_RUN"
    assert writes == []

    # The real committed rebalance on the live ledger refreshes the status file once.
    r_live = pd_mod.run_live_rebalance(db_path=live_db, events_path=None, maker_window_min=0)
    assert r_live["status"] == "COMMITTED"
    assert writes == [live_db]
