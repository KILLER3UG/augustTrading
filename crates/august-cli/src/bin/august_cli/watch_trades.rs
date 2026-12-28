//! `watch-trades`: waits until something happens to an open paper trade.

use std::io::Write;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use august_cli::rpc::Desk;

use super::{print, Cli};

/// The longest that one call to the app waits. `paper_watch` allows at most 48 seconds.
const WAIT_SECS: u64 = 45;
/// How much longer than the wait a call may take.
const ANSWER_SECS: u64 = 20;
const DEFAULT_TIMEOUT_MIN: u32 = 60;

impl Cli {
    /// Prints the next events and stops, or with `--stream` prints each one on its own line and goes on.
    /// `--timeout-min 0` waits for ever. The exit code is 3 when the time ran out.
    pub fn watch_trades(&self) -> Result<u8, String> {
        let minutes = self.args.flag_u32("timeout-min")?.unwrap_or(DEFAULT_TIMEOUT_MIN);
        let deadline = (minutes > 0).then(|| Instant::now() + Duration::from_secs(60 * u64::from(minutes)));
        let is_stream = self.args.has("stream");
        let mut cursor = self.args.flag_u32("since")?.map(u64::from);
        loop {
            let left = deadline.map(|end| end.saturating_duration_since(Instant::now()));
            if left == Some(Duration::ZERO) {
                print(&json!({ "ok": true, "timedOut": true, "cursor": cursor, "events": [] }));
                return Ok(3);
            }
            let wait = left.map_or(WAIT_SECS, |left| left.as_secs().clamp(1, WAIT_SECS));
            let mut params = self.tool_params("paper_watch", &self.watch_arguments(wait, cursor));
            // "all" is for the tool. For the call itself it would be a profile with that name.
            if params["profile"] == json!("all") {
                params["profile"] = Value::Null;
            }
            let answer = self.desk.call("tools.call", params, (wait + ANSWER_SECS) * 1_000)?;
            if answer["ok"] != json!(true) {
                print(&answer);
                return Ok(1);
            }
            let content = answer["content"].as_str().ok_or("paper_watch returned no content")?;
            let read: Value = serde_json::from_str(content).map_err(|e| {
                let start: String = content.chars().take(200).collect();
                format!("paper_watch returned non-JSON content ({e}): {start}")
            })?;
            cursor = read["cursor"].as_u64().or(cursor);
            if read["events"].as_array().is_none_or(|events| events.is_empty()) {
                continue;
            }
            if !is_stream {
                print(&read);
                return Ok(0);
            }
            println!("{read}");
            // Whoever reads the stream must see each event when it happens.
            std::io::stdout().flush().map_err(|e| e.to_string())?;
        }
    }

    fn watch_arguments(&self, wait_secs: u64, cursor: Option<u64>) -> Value {
        let mut arguments = json!({ "action": "wait", "timeout_sec": wait_secs });
        if let Some(profile) = self.args.profile() {
            arguments["profile"] = json!(profile);
        }
        if let Some(symbol) = self.args.symbol() {
            arguments["symbol"] = json!(symbol.trim().to_ascii_uppercase());
        }
        if let Some(cursor) = cursor {
            arguments["since_seq"] = json!(cursor);
        }
        arguments
    }
}
