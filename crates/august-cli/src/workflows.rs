//! Multi-tool desk workflows shared by `august-cli` and `august-mcp`.
//!
//! Running the read-only gather in parallel over one session turns 5 sequential
//! round trips into 1, and attaches a deterministic pre-flight Evidence Summary
//! so callers see immediately whether a base rate (`>= 5` samples) and every
//! required step succeeded before running `trade_math` or `emit_signal`.

use serde_json::{json, Value};

use crate::rpc::Desk;

/// Minimum sample size for a valid base rate (matches `MIN_RATE_SAMPLE` in
/// `src/services/learning/setupClusterStats.ts` and `mcpPrompts.golden.json`).
pub const MIN_BASE_RATE_SAMPLES: u64 = 5;

/// One tool's exit code: 2 for HELD, 1 for a refusal or failure, 0 for ok.
pub fn tool_exit(read: &Value) -> u8 {
    if read.get("held").and_then(Value::as_bool) == Some(true) {
        2
    } else if read.get("ok").and_then(Value::as_bool) != Some(true) {
        1
    } else {
        0
    }
}

/// Result of one step inside a multi-tool workflow.
#[derive(Clone, Debug)]
pub struct StepOutcome {
    pub name: String,
    pub code: u8,
    pub result: Value,
}

impl StepOutcome {
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "ok": self.code == 0,
            "held": self.code == 2,
            "result": self.result,
        })
    }
}

/// Deterministic pre-flight evidence check built from the 5 analyze steps.
#[derive(Clone, Debug)]
pub struct EvidenceSummary {
    pub steps_ok: usize,
    pub steps_total: usize,
    pub failed_steps: Vec<String>,
    pub base_rate_tool: String,
    pub base_rate_available: bool,
    pub base_rate_samples: Option<u64>,
    pub base_rate_reason: Option<String>,
    pub ready_for_trade_math: bool,
    pub warnings: Vec<String>,
    pub next_step: String,
}

impl EvidenceSummary {
    pub fn to_json(&self) -> Value {
        json!({
            "stepsOk": self.steps_ok,
            "stepsTotal": self.steps_total,
            "failedSteps": self.failed_steps,
            "baseRateTool": self.base_rate_tool,
            "baseRateAvailable": self.base_rate_available,
            "baseRateSamples": self.base_rate_samples,
            "minBaseRateSamples": MIN_BASE_RATE_SAMPLES,
            "baseRateSufficient": self.base_rate_available && self.base_rate_samples.is_some_and(|n| n >= MIN_BASE_RATE_SAMPLES),
            "readyForTradeMath": self.ready_for_trade_math,
            "warnings": self.warnings,
            "nextStep": self.next_step,
        })
    }

    pub fn format_header(&self, symbol: &str, interval: &str, session: &str) -> String {
        let verdict = if self.ready_for_trade_math {
            "READY FOR trade_math"
        } else {
            "THIN / INCOMPLETE — check warnings before emit_signal"
        };
        let br_status = match (self.base_rate_available, self.base_rate_samples) {
            (true, Some(n)) if n >= MIN_BASE_RATE_SAMPLES => {
                format!("OK ({n} samples >= {MIN_BASE_RATE_SAMPLES} via {})", self.base_rate_tool)
            }
            (_, Some(n)) => {
                format!("THIN ({n} sample(s) < {MIN_BASE_RATE_SAMPLES} via {})", self.base_rate_tool)
            }
            (true, None) => format!("OK (via {})", self.base_rate_tool),
            (false, None) => {
                let reason = self.base_rate_reason.as_deref().unwrap_or("unavailable");
                format!("UNAVAILABLE ({reason})")
            }
        };
        let mut lines = vec![
            format!("August analyze · {symbol} ({interval}) · session={session}"),
            format!("Evidence summary: {}/{} steps OK · base rate: {br_status} · status: {verdict}", self.steps_ok, self.steps_total),
        ];
        for w in &self.warnings {
            lines.push(format!("  ! {w}"));
        }
        lines.push(format!("Next: {}", self.next_step));
        lines.join("\n")
    }
}

/// Inspect a `setup_base_rate` or `setup_replay` tool result to extract
/// availability, sample count, and any unavailability reason without guessing.
fn inspect_base_rate(step: Option<&StepOutcome>) -> (bool, Option<u64>, Option<String>) {
    let Some(step) = step else {
        return (false, None, Some("base-rate step missing".into()));
    };
    if step.code != 0 {
        let msg = step
            .result
            .get("content")
            .and_then(Value::as_str)
            .map(|s| s.chars().take(160).collect())
            .unwrap_or_else(|| "tool failed".into());
        return (false, None, Some(msg));
    }

    // The desk wraps tool JSON payloads as a JSON-encoded string inside `content`,
    // and cached desk tools (`setup_replay`, etc.) prepend a `[DESK CACHE — ...]\n`
    // note before the JSON object. Strip any non-JSON preamble before parsing.
    let parsed_content: Option<Value> = step
        .result
        .get("content")
        .and_then(Value::as_str)
        .and_then(|s| {
            serde_json::from_str::<Value>(s).ok().or_else(|| {
                let start = s.find('{')?;
                serde_json::from_str::<Value>(&s[start..]).ok()
            })
        });
    let payload = parsed_content.as_ref().unwrap_or(&step.result);

    // 1. Journal envelope (`setup_base_rate`): `{ data_quality: { available, reason }, values: { sample } }`
    if let Some(dq) = payload.get("data_quality") {
        let available = dq.get("available").and_then(Value::as_bool).unwrap_or(false);
        let reason = dq.get("reason").and_then(Value::as_str).map(str::to_owned);
        let sample = payload
            .pointer("/values/sample")
            .and_then(Value::as_u64)
            .or_else(|| payload.pointer("/values/sampleCount").and_then(Value::as_u64));
        if available {
            return (true, sample, reason);
        }
        return (false, sample, reason.or_else(|| Some("base rate unavailable".into())));
    }

    // 2. Setup replay envelope (`setup_replay`): `{ ok, sampleCount, error? }`
    if let Some(sample) = payload.get("sampleCount").and_then(Value::as_u64) {
        let ok = payload.get("ok").and_then(Value::as_bool).unwrap_or(true);
        let reason = payload.get("error").and_then(Value::as_str).map(str::to_owned);
        return (ok && sample >= MIN_BASE_RATE_SAMPLES, Some(sample), reason);
    }

    // 3. Fallback: if the step succeeded with plain text, check if it looks like a refusal.
    if let Some(text) = step.result.get("content").and_then(Value::as_str) {
        let lower = text.to_ascii_lowercase();
        if lower.contains("sample too thin") || lower.contains("no rows yet") || lower.contains("no base rate") {
            return (false, None, Some(text.chars().take(160).collect()));
        }
    }

    (true, None, None)
}

/// Build the deterministic Evidence Summary from completed analyze steps.
pub fn summarize_evidence(steps: &[StepOutcome], base_rate_tool: &str) -> EvidenceSummary {
    let steps_total = steps.len();
    let mut failed_steps = Vec::new();
    let mut warnings = Vec::new();
    for s in steps {
        if s.code != 0 {
            failed_steps.push(s.name.clone());
            warnings.push(format!("Step \"{}\" failed — do not guess missing values.", s.name));
        }
    }
    let steps_ok = steps_total.saturating_sub(failed_steps.len());

    let br_step = steps.iter().find(|s| s.name == base_rate_tool);
    let (base_rate_available, base_rate_samples, base_rate_reason) = inspect_base_rate(br_step);
    let base_rate_sufficient =
        base_rate_available && base_rate_samples.is_some_and(|n| n >= MIN_BASE_RATE_SAMPLES);

    if !base_rate_sufficient {
        let detail = match (base_rate_samples, base_rate_reason.as_deref()) {
            (Some(n), Some(r)) => format!("Base rate thin ({n} < {MIN_BASE_RATE_SAMPLES} samples): {r}"),
            (Some(n), None) => format!("Base rate thin: {n} sample(s) (need >= {MIN_BASE_RATE_SAMPLES})."),
            (None, Some(r)) => format!("Base rate unavailable: {r}"),
            (None, None) => format!("Base rate sample count unverified (need >= {MIN_BASE_RATE_SAMPLES})."),
        };
        warnings.push(format!(
            "{detail} Run setup_replay for the specific setup or refuse emit_signal."
        ));
    }

    let ready_for_trade_math = failed_steps.is_empty() && base_rate_sufficient;
    let next_step = if ready_for_trade_math {
        "Verify structure vs derivatives alignment, then run trade_math on entry/stop/target before emit_signal."
            .to_owned()
    } else {
        "Resolve the warning(s) above (or run setup_replay for a named setup) before trade_math; refuse if evidence remains thin."
            .to_owned()
    };

    EvidenceSummary {
        steps_ok,
        steps_total,
        failed_steps,
        base_rate_tool: base_rate_tool.to_owned(),
        base_rate_available,
        base_rate_samples,
        base_rate_reason,
        ready_for_trade_math,
        warnings,
        next_step,
    }
}

/// Run a list of `(tool_name, arguments)` calls concurrently against `desk`.
fn run_parallel_steps<D: Desk>(
    desk: &D,
    specs: &[(String, Value)],
    session: &str,
    timeout_ms: u64,
) -> Vec<StepOutcome> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = specs
            .iter()
            .map(|(name, arguments)| {
                let name = name.clone();
                let arguments = arguments.clone();
                scope.spawn(move || {
                    let read = desk
                        .call(
                            "tools.call",
                            json!({ "name": name, "arguments": arguments, "session": session }),
                            timeout_ms,
                        )
                        .unwrap_or_else(|error| json!({ "ok": false, "content": error }));
                    let code = tool_exit(&read);
                    StepOutcome { name, code, result: read }
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join().unwrap_or_else(|_| StepOutcome {
                    name: "unknown".into(),
                    code: 1,
                    result: json!({ "ok": false, "content": "worker panicked" }),
                })
            })
            .collect()
    })
}

/// Run August's 5-step read-only analysis gather concurrently and attach the
/// deterministic pre-flight Evidence Summary.
///
/// When `setup` is provided (e.g. `"trend_pullback"`), step 5 runs
/// `setup_replay` for that setup; otherwise step 5 runs `setup_base_rate` for
/// the symbol's coin.
pub fn run_analyze<D: Desk>(
    desk: &D,
    symbol: &str,
    interval: &str,
    setup: Option<&str>,
    session: &str,
    timeout_ms: u64,
) -> (Vec<StepOutcome>, EvidenceSummary, u8) {
    let symbol = symbol.trim().to_ascii_uppercase();
    let interval = interval.trim();
    let (base_rate_tool, base_rate_args) = match setup.map(str::trim).filter(|s| !s.is_empty()) {
        Some(kind) => (
            "setup_replay",
            json!({ "symbol": symbol, "interval": interval, "setup": kind }),
        ),
        None => ("setup_base_rate", json!({ "coin": symbol })),
    };

    let specs = vec![
        ("get_market_packet".to_owned(), json!({ "symbol": symbol })),
        ("swing_structure".to_owned(), json!({ "symbol": symbol, "interval": interval })),
        ("sr_zones".to_owned(), json!({ "symbol": symbol, "interval": interval })),
        ("get_derivatives".to_owned(), json!({ "symbol": symbol })),
        (base_rate_tool.to_owned(), base_rate_args),
    ];

    let outcomes = run_parallel_steps(desk, &specs, session, timeout_ms);
    let summary = summarize_evidence(&outcomes, base_rate_tool);
    let worst = outcomes.iter().map(|s| s.code).max().unwrap_or(0);
    (outcomes, summary, worst)
}

/// Run `signal_list` and `signal_track_record` concurrently in one round trip.
pub fn run_signals<D: Desk>(desk: &D, session: &str, timeout_ms: u64) -> (Vec<StepOutcome>, u8) {
    let specs = vec![
        ("signal_list".to_owned(), json!({})),
        ("signal_track_record".to_owned(), json!({})),
    ];
    let outcomes = run_parallel_steps(desk, &specs, session, timeout_ms);
    let worst = outcomes.iter().map(|s| s.code).max().unwrap_or(0);
    (outcomes, worst)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok_step(name: &str, content: Value) -> StepOutcome {
        StepOutcome {
            name: name.into(),
            code: 0,
            result: json!({ "ok": true, "content": content.to_string() }),
        }
    }

    #[test]
    fn summary_marks_ready_when_all_steps_pass_and_base_rate_has_5_or_more_samples() {
        let steps = vec![
            ok_step("get_market_packet", json!({ "price": 70000 })),
            ok_step("swing_structure", json!({ "trend": "up" })),
            ok_step("sr_zones", json!({ "zones": [] })),
            ok_step("get_derivatives", json!({ "funding": 0.0001 })),
            ok_step(
                "setup_base_rate",
                json!({
                    "data_quality": { "available": true },
                    "values": { "sample": 12, "win_rate": 58.3 }
                }),
            ),
        ];
        let summary = summarize_evidence(&steps, "setup_base_rate");
        assert_eq!(summary.steps_ok, 5);
        assert_eq!(summary.base_rate_samples, Some(12));
        assert!(summary.base_rate_available);
        assert!(summary.ready_for_trade_math);
        assert!(summary.warnings.is_empty());
    }

    #[test]
    fn summary_warns_when_journal_base_rate_is_thin() {
        let steps = vec![
            ok_step("get_market_packet", json!({})),
            ok_step("swing_structure", json!({})),
            ok_step("sr_zones", json!({})),
            ok_step("get_derivatives", json!({})),
            ok_step(
                "setup_base_rate",
                json!({
                    "data_quality": { "available": false, "reason": "sample too thin: 2 matching closed rows (need ≥5)" },
                    "values": null
                }),
            ),
        ];
        let summary = summarize_evidence(&steps, "setup_base_rate");
        assert_eq!(summary.steps_ok, 5);
        assert!(!summary.base_rate_available);
        assert!(!summary.ready_for_trade_math);
        assert_eq!(summary.warnings.len(), 1);
        assert!(summary.warnings[0].contains("sample too thin"));
    }

    #[test]
    fn summary_supports_setup_replay_sample_count() {
        let steps = vec![
            ok_step("get_market_packet", json!({})),
            ok_step("swing_structure", json!({})),
            ok_step("sr_zones", json!({})),
            ok_step("get_derivatives", json!({})),
            ok_step("setup_replay", json!({ "ok": true, "sampleCount": 8 })),
        ];
        let summary = summarize_evidence(&steps, "setup_replay");
        assert!(summary.ready_for_trade_math);
        assert_eq!(summary.base_rate_samples, Some(8));
    }

    #[test]
    fn summary_parses_cached_market_tool_envelope_for_setup_replay() {
        let cached_content = format!(
            "[DESK CACHE — this payload was fetched 14s ago]\n{}",
            json!({
                "data_quality": { "available": true },
                "values": { "ok": true, "sampleCount": 9 }
            })
        );
        let steps = vec![
            ok_step("get_market_packet", json!({})),
            ok_step("swing_structure", json!({})),
            ok_step("sr_zones", json!({})),
            ok_step("get_derivatives", json!({})),
            StepOutcome {
                name: "setup_replay".into(),
                code: 0,
                result: json!({ "ok": true, "content": cached_content }),
            },
        ];
        let summary = summarize_evidence(&steps, "setup_replay");
        assert!(summary.ready_for_trade_math, "warnings: {:?}", summary.warnings);
        assert_eq!(summary.base_rate_samples, Some(9));
        assert!(summary.warnings.is_empty());
    }
}
