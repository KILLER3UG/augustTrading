#![allow(dead_code)]
//! Shared fixtures for the binary tests: a deterministic candle tape and a
//! process runner that never reaches a real desk.

use std::path::Path;
use std::process::{Command, Output, Stdio};

use serde_json::{json, Value};

/// 400 hourly bars of a swinging tape: trend legs, pullbacks and sweeps, so
/// the setups have something to find. Deterministic — no RNG.
pub fn tape(bars: usize) -> Value {
    let mut out = Vec::with_capacity(bars);
    let mut price = 100.0_f64;
    for i in 0..bars {
        let t = i as f64;
        let drift = (t / 40.0).sin() * 0.9 + (t / 9.0).cos() * 0.45;
        let open = price;
        let close = (price + drift).max(1.0);
        let wick = 0.6 + ((t / 5.0).sin().abs() * 1.4);
        let high = open.max(close) + wick * if i % 17 == 0 { 2.5 } else { 1.0 };
        let low = open.min(close) - wick * if i % 23 == 0 { 2.5 } else { 1.0 };
        let volume = 1_000.0 + ((t / 3.0).sin().abs() * 800.0);
        out.push(json!({ "time": 1_700_000_000 + i as i64 * 3600, "open": open, "high": high, "low": low, "close": close, "volume": volume, "takerBuyVolume": volume * 0.5 }));
        price = close;
    }
    Value::Array(out)
}

/// Run a binary with every discovery path pointed at an empty folder, so no
/// test can ever reach (or be confused by) the trader's real desk.
pub fn run(bin: &str, args: &[&str], isolated: &Path, extra_env: &[(&str, &str)], stdin: Option<&str>) -> Output {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env_remove("AUGUST_BRIDGE_URL")
        .env_remove("AUGUST_BRIDGE_TOKEN")
        .env("AUGUST_BRIDGE_CONFIG", isolated.join("no-such-agent-bridge.json"))
        .env("APPDATA", isolated)
        .env("HOME", isolated)
        .env("USERPROFILE", isolated)
        .env("XDG_CONFIG_HOME", isolated)
        .env_remove("AUGUST_STORE_DIR")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
    let mut child = cmd.spawn().expect("spawn");
    if let Some(text) = stdin {
        use std::io::Write;
        child.stdin.take().unwrap().write_all(text.as_bytes()).unwrap();
    }
    child.wait_with_output().expect("wait")
}

pub fn stdout_json(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        panic!("not JSON ({e}): {}\nstderr: {}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
    })
}
