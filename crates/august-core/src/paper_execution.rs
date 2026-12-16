//! Port of `src/services/tracking/paperExecution.ts` — the simulated fill
//! model and stats-isolation gate of the Paper Execution Lane.
//!
//! August places no real orders, holds no exchange keys and touches no live
//! account. This module only prices a SIMULATED fill: adverse gap-open
//! handling, half-spread + slippage + fee friction, and net R with an
//! explicit round-trip cost. The TypeScript module stays authoritative until
//! parity is proven: `crates/august-core/tests/fixtures/paper_execution.json`
//! is generated FROM it by `scripts/export-rust-parity-fixtures.ts`, and the
//! tests below replay every case.
//!
//! Ported surface: assumption normalisation and formatting, the simulation
//! stats gate (`isSimulatedTrade`, `filterTradesBySimulationMode`,
//! `countSimulatedTrades`), the exclusion notice, entry/exit fill pricing and
//! net R. TS callers: `positionTracker`, `journalTracking`, `signalService`.
//!
//! JavaScript semantics handled explicitly:
//!  - `Math.round` is [`js_round`] (half toward +∞), never `f64::round`
//!    (half away from zero) — the fixture pins a negative half;
//!  - `Number(n.toPrecision(6))` is a six-significant-digit format + parse;
//!  - `typeof x === 'number' && Number.isFinite(x) && x > 0` is
//!    `Option<f64>::filter`: absent, null, NaN, ±∞ and non-positive all fail;
//!  - `Math.max(0, Math.trunc(n))` PROPAGATES NaN, which Rust's `f64::max`
//!    does not, so the notice handles NaN before clamping;
//!  - template-literal numbers go through the shared `String(n)` formatter;
//!  - numbers are `f64` throughout, mirroring JavaScript's single number type.

use serde::{Deserialize, Serialize};

use crate::math::{js_number_to_string, js_round};

// ── constants ──────────────────────────────────────────────────────────────

/// Default simulated fill assumptions: 5 bps fee per side, 4 bps full spread,
/// 3 bps slippage, gap-open fills.
pub const DEFAULT_PAPER_FILL_ASSUMPTIONS: PaperFillAssumptions = PaperFillAssumptions {
    fee_bps: 5.0,
    spread_bps: 4.0,
    slippage_bps: 3.0,
    gap_fill_mode: GapFillMode::GapOpen,
};

/// The line stamped on every simulated receipt.
pub const PAPER_EXECUTION_RECEIPT: &str = "Simulated — nothing executed on any exchange.";

// ── assumptions ───────────────────────────────────────────────────────────

/// How a candle that opens past a stop or trigger is filled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GapFillMode {
    /// Fill at the bar open when it gaps past the level.
    GapOpen,
}

/// The effective fill assumptions: per-side fee, full spread and slippage in
/// basis points, plus the gap mode.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperFillAssumptions {
    pub fee_bps: f64,
    pub spread_bps: f64,
    pub slippage_bps: f64,
    pub gap_fill_mode: GapFillMode,
}

/// The untrusted partial shape `normalizePaperFillAssumptions` accepts.
/// Non-number junk is a boundary concern (it fails deserialization); `None`
/// and non-finite/negative values fall back to the defaults, as in TS.
#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PaperFillAssumptionsInput {
    pub fee_bps: Option<f64>,
    pub spread_bps: Option<f64>,
    pub slippage_bps: Option<f64>,
}

/// Clamp every field. The gap mode is always `gap_open` (the TS normaliser
/// ignores any stored value).
pub fn normalize_paper_fill_assumptions(
    input: Option<&PaperFillAssumptionsInput>,
) -> PaperFillAssumptions {
    let pick = |value: Option<f64>, fallback: f64| match value {
        Some(v) if v.is_finite() && v >= 0.0 => v,
        _ => fallback,
    };
    PaperFillAssumptions {
        fee_bps: pick(
            input.and_then(|i| i.fee_bps),
            DEFAULT_PAPER_FILL_ASSUMPTIONS.fee_bps,
        ),
        spread_bps: pick(
            input.and_then(|i| i.spread_bps),
            DEFAULT_PAPER_FILL_ASSUMPTIONS.spread_bps,
        ),
        slippage_bps: pick(
            input.and_then(|i| i.slippage_bps),
            DEFAULT_PAPER_FILL_ASSUMPTIONS.slippage_bps,
        ),
        gap_fill_mode: GapFillMode::GapOpen,
    }
}

/// One audited line: `Simulated · 5bps fee/side · 4bps spread · 3bps slip ·
/// gap-open fills`.
pub fn format_paper_fill_assumptions(
    assumptions: Option<&PaperFillAssumptionsInput>,
) -> String {
    let a = normalize_paper_fill_assumptions(assumptions);
    format!(
        "Simulated · {}bps fee/side · {}bps spread · {}bps slip · gap-open fills",
        js_number_to_string(a.fee_bps),
        js_number_to_string(a.spread_bps),
        js_number_to_string(a.slippage_bps)
    )
}

// ── simulation stats gate ─────────────────────────────────────────────────

/// Which trades a statistics read includes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SimulationStatsMode {
    /// Exclude simulated rows (the default).
    #[default]
    Real,
    /// Only simulated rows.
    Simulated,
    /// Everything.
    All,
}

/// The two flags the gate reads from a trade or journal row. Implement it on
/// the row type; `None` is an absent flag (or a null `analysis`).
pub trait SimulatedTrade {
    /// `trade.simulated`
    fn simulated_flag(&self) -> Option<bool>;
    /// `trade.analysis?.simulated`
    fn analysis_simulated_flag(&self) -> Option<bool>;
}

/// A row is simulated when EITHER flag is exactly true.
pub fn is_simulated_trade<T: SimulatedTrade>(trade: Option<&T>) -> bool {
    let Some(trade) = trade else {
        return false;
    };
    trade.simulated_flag() == Some(true) || trade.analysis_simulated_flag() == Some(true)
}

/// Keep the rows the mode admits, preserving order and identity.
pub fn filter_trades_by_simulation_mode<T: SimulatedTrade + Clone>(
    trades: Option<&[T]>,
    mode: SimulationStatsMode,
) -> Vec<T> {
    let list = trades.unwrap_or(&[]);
    match mode {
        SimulationStatsMode::All => list.to_vec(),
        SimulationStatsMode::Simulated => list
            .iter()
            .filter(|t| is_simulated_trade(Some(*t)))
            .cloned()
            .collect(),
        SimulationStatsMode::Real => list
            .iter()
            .filter(|t| !is_simulated_trade(Some(*t)))
            .cloned()
            .collect(),
    }
}

/// How many rows are simulated.
pub fn count_simulated_trades<T: SimulatedTrade>(trades: Option<&[T]>) -> usize {
    trades
        .unwrap_or(&[])
        .iter()
        .filter(|t| is_simulated_trade(Some(*t)))
        .count()
}

/// `Simulated excluded (N)`; a negative or fractional count is clamped to a
/// whole number, and NaN stays NaN like `Math.max(0, Math.trunc(NaN))`.
pub fn paper_stats_exclusion_notice(simulated_count: f64) -> String {
    let count = if simulated_count.is_nan() {
        f64::NAN
    } else {
        simulated_count.trunc().max(0.0)
    };
    format!("Simulated excluded ({})", js_number_to_string(count))
}

// ── fill pricing ─────────────────────────────────────────────────────────

/// The side a fill is priced for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaperDirection {
    Long,
    Short,
}

impl PaperDirection {
    fn is_long(self) -> bool {
        matches!(self, Self::Long)
    }
}

/// Which kind of exit a fill prices.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaperExitKind {
    /// Resting target: no spread or slippage crossed.
    Tp,
    /// Stop: spread + slippage, gap-open aware.
    Sl,
    /// Trader-initiated: the same friction as a stop.
    Manual,
}

/// A priced simulated fill.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperFillResult {
    pub fill_price: f64,
    pub reference_price: f64,
    pub gap_adjusted: bool,
    pub fee_bps: f64,
    pub spread_bps: f64,
    pub slippage_bps: f64,
    /// Total one-way friction in bps (half-spread + slippage + fee).
    pub cost_bps_one_way: f64,
    pub summary: String,
}

/// `paperExecution`'s `roundPrice`: two decimals at |n| >= 100, four at
/// |n| >= 1, otherwise six significant digits. A non-finite input reads 0.
/// Shared with `paper.rs` (its stop-fill line): one implementation.
pub(crate) fn round_price(n: f64) -> f64 {
    if !n.is_finite() {
        return 0.0;
    }
    let abs = n.abs();
    if abs >= 100.0 {
        js_round(n * 100.0) / 100.0
    } else if abs >= 1.0 {
        js_round(n * 10_000.0) / 10_000.0
    } else {
        to_precision_6(n)
    }
}

/// `Number(n.toPrecision(6))`: six significant decimal digits, correctly
/// rounded. Formatting the mantissa with five fraction digits is the same
/// rounding the spec defines; parsing returns it to an f64.
fn to_precision_6(n: f64) -> f64 {
    if n == 0.0 {
        return 0.0;
    }
    format!("{:.5e}", n).parse::<f64>().unwrap_or(n)
}

/// `Math.round(n * 100) / 100`.
fn round_r(n: f64) -> f64 {
    js_round(n * 100.0) / 100.0
}

/// A candle open is usable only when it is a finite positive number.
fn usable_open(bar_open: Option<f64>) -> Option<f64> {
    bar_open.filter(|v| v.is_finite() && *v > 0.0)
}

/// Entry fill: gap-open when the bar opens adversely past the trigger, then
/// half-spread + slippage against the trader.
#[derive(Debug, Clone, Copy)]
pub struct PaperEntryFillInput {
    pub direction: PaperDirection,
    pub reference_price: f64,
    pub bar_open: Option<f64>,
    pub assumptions: Option<PaperFillAssumptionsInput>,
}

pub fn compute_paper_entry_fill(input: &PaperEntryFillInput) -> PaperFillResult {
    let a = normalize_paper_fill_assumptions(input.assumptions.as_ref());
    let reference = input.reference_price;
    let is_long = input.direction.is_long();
    let open = usable_open(input.bar_open);

    // Gap-open: if the bar opens adversely past the trigger/entry, fill from
    // the open.
    let gap_adjusted = open.is_some_and(|open| {
        if is_long {
            open > reference
        } else {
            open < reference
        }
    });
    let base = match (gap_adjusted, open) {
        (true, Some(open)) => open,
        _ => reference,
    };
    let price_friction_bps = a.spread_bps / 2.0 + a.slippage_bps;
    let slip_factor = price_friction_bps / 10_000.0;
    let raw_fill = if is_long {
        base * (1.0 + slip_factor)
    } else {
        base * (1.0 - slip_factor)
    };
    let fill_price = round_price(raw_fill);
    let cost_bps_one_way = price_friction_bps + a.fee_bps;

    PaperFillResult {
        fill_price,
        reference_price: reference,
        gap_adjusted,
        fee_bps: a.fee_bps,
        spread_bps: a.spread_bps,
        slippage_bps: a.slippage_bps,
        cost_bps_one_way,
        summary: format!(
            "{}{}",
            format_paper_fill_assumptions(input.assumptions.as_ref()),
            if gap_adjusted {
                format!(" · gap-open @ {}", round_price(base))
            } else {
                String::new()
            }
        ),
    }
}

/// Exit fill:
/// - stop and manual exits cross the spread, suffer slippage, and fill at the
///   bar open when it gaps adversely through the stop level;
/// - target exits fill at the target (or a better gap open) with no spread or
///   slippage.
#[derive(Debug, Clone, Copy)]
pub struct PaperExitFillInput {
    pub direction: PaperDirection,
    pub exit_kind: PaperExitKind,
    pub reference_price: f64,
    pub bar_open: Option<f64>,
    pub assumptions: Option<PaperFillAssumptionsInput>,
}

pub fn compute_paper_exit_fill(input: &PaperExitFillInput) -> PaperFillResult {
    let a = normalize_paper_fill_assumptions(input.assumptions.as_ref());
    let reference = input.reference_price;
    let is_long = input.direction.is_long();
    let open = usable_open(input.bar_open);

    let mut gap_adjusted = false;
    let mut base = reference;
    match input.exit_kind {
        PaperExitKind::Sl | PaperExitKind::Manual => {
            if let Some(open) = open {
                if if is_long { open < reference } else { open > reference } {
                    base = open;
                    gap_adjusted = true;
                }
            }
        }
        PaperExitKind::Tp => {
            if let Some(open) = open {
                if if is_long { open > reference } else { open < reference } {
                    base = open;
                    gap_adjusted = true;
                }
            }
        }
    }

    let price_friction_bps = match input.exit_kind {
        PaperExitKind::Tp => 0.0,
        _ => a.spread_bps / 2.0 + a.slippage_bps,
    };
    let slip_factor = price_friction_bps / 10_000.0;
    let raw_fill = if is_long {
        base * (1.0 - slip_factor)
    } else {
        base * (1.0 + slip_factor)
    };
    let fill_price = round_price(raw_fill);
    let cost_bps_one_way = price_friction_bps + a.fee_bps;

    PaperFillResult {
        fill_price,
        reference_price: reference,
        gap_adjusted,
        fee_bps: a.fee_bps,
        spread_bps: a.spread_bps,
        slippage_bps: a.slippage_bps,
        cost_bps_one_way,
        summary: format!(
            "{}{}",
            format_paper_fill_assumptions(input.assumptions.as_ref()),
            if gap_adjusted {
                format!(" · gap-open exit @ {}", round_price(base))
            } else {
                String::new()
            }
        ),
    }
}

/// Gross R, explicit round-trip cost R (2×fee + spread + slippage), net R.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperNetR {
    pub gross_r: f64,
    pub cost_r: f64,
    pub net_r: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct PaperNetRInput {
    pub entry_price: f64,
    pub exit_price: f64,
    pub stop_price: f64,
    pub direction: PaperDirection,
    pub assumptions: Option<PaperFillAssumptionsInput>,
}

pub fn compute_paper_net_r(input: &PaperNetRInput) -> PaperNetR {
    let a = normalize_paper_fill_assumptions(input.assumptions.as_ref());
    let entry = input.entry_price;
    let exit = input.exit_price;
    let stop = input.stop_price;
    let risk = (entry - stop).abs();
    if !entry.is_finite() || !exit.is_finite() || !stop.is_finite() || entry <= 0.0 || risk <= 0.0 {
        return PaperNetR {
            gross_r: 0.0,
            cost_r: 0.0,
            net_r: 0.0,
        };
    }
    let signed_move = if input.direction.is_long() {
        exit - entry
    } else {
        entry - exit
    };
    let gross_r = round_r(signed_move / risk);
    let stop_distance_pct = (risk / entry) * 100.0;
    let total_round_trip_bps = 2.0 * a.fee_bps + a.spread_bps + a.slippage_bps;
    let round_trip_cost_pct = total_round_trip_bps / 100.0;
    let cost_r = if stop_distance_pct > 0.0 {
        round_r(round_trip_cost_pct / stop_distance_pct)
    } else {
        0.0
    };
    let net_r = round_r(gross_r - cost_r);
    PaperNetR {
        gross_r,
        cost_r,
        net_r,
    }
}

// ── tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::Value;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/paper_execution.json"))
            .expect("paper_execution fixture is valid JSON")
    }

    fn cases<'a>(fx: &'a Value, prefix: &'a str) -> impl Iterator<Item = &'a Value> + 'a {
        fx["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .filter(move |c| {
                c["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with(prefix))
            })
    }

    fn case<'a>(fx: &'a Value, name: &str) -> &'a Value {
        fx["cases"]
            .as_array()
            .expect("cases array")
            .iter()
            .find(|c| c["name"] == Value::String(name.to_string()))
            .unwrap_or_else(|| panic!("fixture case {name} exists"))
    }

    /// The fixture writes non-finite numbers as sentinel strings (JSON has no
    /// spelling for them).
    fn read_num(v: &Value) -> f64 {
        match v {
            Value::Number(n) => n.as_f64().expect("number"),
            Value::String(s) => match s.as_str() {
                "NaN" => f64::NAN,
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                other => panic!("not a number sentinel: {other}"),
            },
            Value::Null => f64::NAN,
            other => panic!("not a number: {other}"),
        }
    }

    fn opt_num(v: Option<&Value>) -> Option<f64> {
        match v {
            None | Some(Value::Null) => None,
            Some(x) => Some(read_num(x)),
        }
    }

    fn assumptions_input(v: Option<&Value>) -> Option<PaperFillAssumptionsInput> {
        let v = v?;
        if v.is_null() {
            return None;
        }
        let obj = v.as_object().expect("assumptions is an object");
        let field = |key: &str| opt_num(obj.get(key));
        Some(PaperFillAssumptionsInput {
            fee_bps: field("feeBps"),
            spread_bps: field("spreadBps"),
            slippage_bps: field("slippageBps"),
        })
    }

    fn assert_num(got: f64, expected: &Value, what: &str) {
        let want = read_num(expected);
        assert!(
            got == want || (got.is_nan() && want.is_nan()),
            "{what}: got {got:?}, expected {want:?}"
        );
    }


    fn read_direction(s: &str) -> PaperDirection {
        match s {
            "Long" => PaperDirection::Long,
            "Short" => PaperDirection::Short,
            other => panic!("unknown direction {other}"),
        }
    }

    fn read_exit_kind(s: &str) -> PaperExitKind {
        match s {
            "tp" => PaperExitKind::Tp,
            "sl" => PaperExitKind::Sl,
            "manual" => PaperExitKind::Manual,
            other => panic!("unknown exit kind {other}"),
        }
    }

    fn read_mode(v: Option<&Value>) -> SimulationStatsMode {
        match v.and_then(Value::as_str) {
            None => SimulationStatsMode::default(),
            Some("real") => SimulationStatsMode::Real,
            Some("simulated") => SimulationStatsMode::Simulated,
            Some("all") => SimulationStatsMode::All,
            Some(other) => panic!("unknown mode {other}"),
        }
    }

    fn assert_fill(got: &PaperFillResult, e: &Value, name: &str) {
        assert_num(got.fill_price, &e["fillPrice"], &format!("{name}.fillPrice"));
        assert_num(
            got.reference_price,
            &e["referencePrice"],
            &format!("{name}.referencePrice"),
        );
        assert_eq!(
            got.gap_adjusted,
            e["gapAdjusted"].as_bool().expect("gapAdjusted"),
            "{name}.gapAdjusted"
        );
        assert_num(got.fee_bps, &e["feeBps"], &format!("{name}.feeBps"));
        assert_num(got.spread_bps, &e["spreadBps"], &format!("{name}.spreadBps"));
        assert_num(
            got.slippage_bps,
            &e["slippageBps"],
            &format!("{name}.slippageBps"),
        );
        assert_num(
            got.cost_bps_one_way,
            &e["costBpsOneWay"],
            &format!("{name}.costBpsOneWay"),
        );
        assert_eq!(
            got.summary,
            e["summary"].as_str().expect("summary"),
            "{name}.summary"
        );
    }

    #[derive(Debug, Clone, PartialEq, Deserialize)]
    struct Row {
        #[serde(default)]
        id: String,
        #[serde(default)]
        simulated: Option<bool>,
        #[serde(default)]
        analysis: Option<AnalysisFlag>,
    }

    #[derive(Debug, Clone, PartialEq, Deserialize)]
    struct AnalysisFlag {
        #[serde(default)]
        simulated: Option<bool>,
    }

    impl SimulatedTrade for Row {
        fn simulated_flag(&self) -> Option<bool> {
            self.simulated
        }

        fn analysis_simulated_flag(&self) -> Option<bool> {
            self.analysis.as_ref().and_then(|a| a.simulated)
        }
    }

    fn rows(v: &Value) -> Vec<Row> {
        serde_json::from_value(v.clone()).expect("rows deserialize")
    }

    #[test]
    fn constants_match_the_typescript_module() {
        let fx = fixture();
        let c = case(&fx, "constants");
        let d = &c["expected"]["defaultAssumptions"];
        assert_num(
            DEFAULT_PAPER_FILL_ASSUMPTIONS.fee_bps,
            &d["feeBps"],
            "default.feeBps",
        );
        assert_num(
            DEFAULT_PAPER_FILL_ASSUMPTIONS.spread_bps,
            &d["spreadBps"],
            "default.spreadBps",
        );
        assert_num(
            DEFAULT_PAPER_FILL_ASSUMPTIONS.slippage_bps,
            &d["slippageBps"],
            "default.slippageBps",
        );
        assert_eq!(
            serde_json::to_value(DEFAULT_PAPER_FILL_ASSUMPTIONS.gap_fill_mode).unwrap(),
            d["gapFillMode"]
        );
        assert_eq!(
            PAPER_EXECUTION_RECEIPT,
            c["expected"]["receipt"].as_str().expect("receipt")
        );
    }

    #[test]
    fn assumption_normalisation_matches() {
        let fx = fixture();
        for c in cases(&fx, "normalize-") {
            let input = assumptions_input(c.get("input"));
            let got = normalize_paper_fill_assumptions(input.as_ref());
            let e = &c["expected"];
            let name = c["name"].as_str().unwrap();
            assert_num(got.fee_bps, &e["feeBps"], &format!("{name}.feeBps"));
            assert_num(got.spread_bps, &e["spreadBps"], &format!("{name}.spreadBps"));
            assert_num(
                got.slippage_bps,
                &e["slippageBps"],
                &format!("{name}.slippageBps"),
            );
            assert_eq!(
                serde_json::to_value(got.gap_fill_mode).unwrap(),
                e["gapFillMode"],
                "{name}.gapFillMode"
            );
        }
    }

    #[test]
    fn assumption_formatting_matches() {
        let fx = fixture();
        for c in cases(&fx, "format-") {
            let input = assumptions_input(c.get("input"));
            assert_eq!(
                format_paper_fill_assumptions(input.as_ref()),
                c["expected"].as_str().expect("formatted line"),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn simulated_flags_match() {
        let fx = fixture();
        for c in cases(&fx, "is-simulated-") {
            let row: Option<Row> = serde_json::from_value(c["input"].clone()).expect("row");
            assert_eq!(
                is_simulated_trade(row.as_ref()),
                c["expected"].as_bool().expect("flag"),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn simulation_filtering_matches() {
        let fx = fixture();
        for c in cases(&fx, "filter-") {
            let input = &c["input"];
            let list = input.get("trades").filter(|v| !v.is_null()).map(rows);
            let mode = read_mode(input.get("mode"));
            let got = filter_trades_by_simulation_mode(list.as_deref(), mode);
            assert_eq!(got, rows(&c["expected"]), "{}", c["name"]);
        }
    }

    #[test]
    fn simulated_count_matches() {
        let fx = fixture();
        for c in cases(&fx, "count-") {
            let list = c.get("input").filter(|v| !v.is_null()).map(rows);
            assert_eq!(
                count_simulated_trades(list.as_deref()) as f64,
                read_num(&c["expected"]),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn exclusion_notice_matches() {
        let fx = fixture();
        for c in cases(&fx, "stats-") {
            assert_eq!(
                paper_stats_exclusion_notice(read_num(&c["input"])),
                c["expected"].as_str().expect("notice"),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn entry_fills_match() {
        let fx = fixture();
        for c in cases(&fx, "entry-") {
            let input = &c["input"];
            let fill = compute_paper_entry_fill(&PaperEntryFillInput {
                direction: read_direction(input["direction"].as_str().expect("direction")),
                reference_price: read_num(&input["referencePrice"]),
                bar_open: opt_num(input.get("barOpen")),
                assumptions: assumptions_input(input.get("assumptions")),
            });
            assert_fill(&fill, &c["expected"], c["name"].as_str().unwrap());
        }
    }

    #[test]
    fn exit_fills_match() {
        let fx = fixture();
        for c in cases(&fx, "exit-") {
            let input = &c["input"];
            let fill = compute_paper_exit_fill(&PaperExitFillInput {
                direction: read_direction(input["direction"].as_str().expect("direction")),
                exit_kind: read_exit_kind(input["exitKind"].as_str().expect("exitKind")),
                reference_price: read_num(&input["referencePrice"]),
                bar_open: opt_num(input.get("barOpen")),
                assumptions: assumptions_input(input.get("assumptions")),
            });
            assert_fill(&fill, &c["expected"], c["name"].as_str().unwrap());
        }
    }

    #[test]
    fn net_r_matches() {
        let fx = fixture();
        for c in cases(&fx, "netr-") {
            let input = &c["input"];
            let got = compute_paper_net_r(&PaperNetRInput {
                entry_price: read_num(&input["entryPrice"]),
                exit_price: read_num(&input["exitPrice"]),
                stop_price: read_num(&input["stopPrice"]),
                direction: read_direction(input["direction"].as_str().expect("direction")),
                assumptions: assumptions_input(input.get("assumptions")),
            });
            let name = c["name"].as_str().unwrap();
            assert_num(got.gross_r, &c["expected"]["grossR"], &format!("{name}.grossR"));
            assert_num(got.cost_r, &c["expected"]["costR"], &format!("{name}.costR"));
            assert_num(got.net_r, &c["expected"]["netR"], &format!("{name}.netR"));
        }
    }
}