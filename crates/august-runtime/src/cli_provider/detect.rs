//! Which programs this computer has, for the settings screen.

use std::path::PathBuf;

use serde::Serialize;

use super::{resolve_cli_launch, CliBackend};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCapabilities {
    pub streaming: bool,
    pub tool_calling: bool,
    pub vision: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliBackendStatus {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub installed: bool,
    pub auth_detected: bool,
    pub auth_hint: String,
    pub capabilities: CliCapabilities,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Whether the program's settings folder exists, and a text about it. Never opens a file there.
fn detect_auth_hint(backend: CliBackend) -> (bool, String) {
    let Some(home) = home_dir() else {
        return (false, "Could not inspect home directory".into());
    };
    let (is_found, found, missing) = match backend {
        CliBackend::Claude => (
            home.join(".claude").exists() || home.join(".claude.json").exists(),
            "Claude CLI config detected (~/.claude)",
            "Run `claude` in a terminal to sign in first",
        ),
        CliBackend::Codex => (
            std::env::var_os("CODEX_HOME").map_or_else(|| home.join(".codex"), PathBuf::from).exists(),
            "Codex CLI config detected",
            "Run `codex login` in a terminal to sign in first",
        ),
        CliBackend::Gemini => (
            home.join(".gemini").exists(),
            "Gemini CLI config detected (~/.gemini)",
            "Run `gemini` in a terminal to sign in first",
        ),
    };
    (is_found, if is_found { found } else { missing }.into())
}

/// Which of the programs are installed and seem to be signed in.
pub fn detect_cli_backends() -> Vec<CliBackendStatus> {
    CliBackend::ALL
        .iter()
        .map(|&backend| {
            let installed = resolve_cli_launch(backend).is_some();
            let (auth_detected, auth_hint) = detect_auth_hint(backend);
            CliBackendStatus {
                id: backend.id().into(),
                label: backend.label().into(),
                base_url: backend.base_url().into(),
                installed,
                auth_detected,
                auth_hint,
                capabilities: CliCapabilities {
                    streaming: true,
                    tool_calling: false,
                    vision: false,
                },
            }
        })
        .collect()
}
