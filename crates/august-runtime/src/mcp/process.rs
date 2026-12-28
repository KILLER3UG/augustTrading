//! Starts a local server, reads its output and notices when it stops.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStderr, ChildStdout};
use tokio::sync::oneshot;

use super::MAX_RESPONSE_BYTES;
use super::server::Server;
use super::wire::{LineFramer, STDERR_KEEP};

/// The environment keys a stdio MCP child inherits from the host process.
pub const BASE_ENV_KEYS: [&str; 15] = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "windir",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "APPDATA",
    "LOCALAPPDATA",
    "SHELL",
    "TERM",
    "LANG",
    "LC_ALL",
];

/// Whether a stdio command is non-empty and free of shell metacharacters.
pub fn command_is_safe(command: &str) -> bool {
    let text = command.trim();
    !text.is_empty()
        && !text
            .chars()
            .any(|c| matches!(c, '&' | '|' | ';' | '<' | '>' | '`' | '$'))
}

fn is_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The program's environment: the basic keys of this process, then the configured pairs with a
/// valid name.
pub fn make_env(configured: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for key in BASE_ENV_KEYS {
        if let Ok(value) = std::env::var(key) {
            out.insert(key.to_owned(), value);
        }
    }
    for (key, value) in configured {
        if is_env_key(key) {
            out.insert(key.clone(), value.clone());
        }
    }
    out
}

pub(super) async fn read_stdout(server: Arc<Server>, mut stdout: ChildStdout) {
    let mut framer = LineFramer::new(MAX_RESPONSE_BYTES);
    let mut chunk = [0u8; 8_192];
    loop {
        match stdout.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => match framer.push(&chunk[..read]) {
                Ok(lines) => {
                    for line in lines {
                        if line.iter().all(u8::is_ascii_whitespace) {
                            continue;
                        }
                        if let Ok(message) = serde_json::from_slice::<Value>(&line) {
                            server.dispatch_message(message).await;
                        }
                    }
                }
                Err(()) => {
                    server.on_stdout_cap().await;
                    return;
                }
            },
        }
    }
}

pub(super) async fn read_stderr(server: Arc<Server>, mut stderr: ChildStderr) {
    let mut chunk = [0u8; 4_096];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let text = String::from_utf8_lossy(&chunk[..read]);
                let mut stored = server.stderr.lock().await;
                stored.push_str(&text);
                if stored.chars().count() > STDERR_KEEP {
                    let kept: String = stored
                        .chars()
                        .rev()
                        .take(STDERR_KEEP)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    *stored = kept;
                }
            }
        }
    }
}

pub(super) async fn watch_child(server: Arc<Server>, mut child: Child, kill: oneshot::Receiver<()>) {
    enum Stop {
        Exited(std::io::Result<std::process::ExitStatus>),
        Killed,
    }
    let stop = tokio::select! {
        status = child.wait() => Stop::Exited(status),
        _ = kill => Stop::Killed,
    };
    let status = match stop {
        Stop::Exited(status) => status.ok(),
        Stop::Killed => {
            let _ = child.start_kill();
            child.wait().await.ok()
        }
    };
    let code = status.and_then(|status| status.code());
    server.on_child_exit(code).await;
}
