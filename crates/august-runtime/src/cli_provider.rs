//! Allowlisted Local CLI Subscription Bridge (`claude`, `codex`, `gemini`).
//!
//! SECURITY INVARIANTS:
//! - Strict binary allowlist: ONLY `claude`, `codex`, and `gemini` (via
//!   `cli://claude`, `cli://codex`, `cli://gemini`). Arbitrary paths, URLs,
//!   flags, or executables are unconditionally refused.
//! - ZERO shell execution: never spawns `cmd.exe`, `powershell`, `sh`, or
//!   `bash`. Native executables run directly; npm `.cmd` shims on Windows are
//!   parsed safely to spawn `node.exe <script>` directly.
//! - Prompt text is ALWAYS passed over `stdin` (never CLI argv), and optional
//!   model IDs are regex-restricted (`[A-Za-z0-9._:/-]`, never starting with `-`).
//! - Child processes set `kill_on_drop(true)` and hook into
//!   `CancellationRegistry` so pressing Stop immediately kills the subprocess.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc::UnboundedSender;

use crate::provider::{
    CancellationRegistry, ProviderChunk, ProviderError, ProviderRequest, ProviderResponse,
};

const CLI_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliBackend {
    Claude,
    Codex,
    Gemini,
}

impl CliBackend {
    pub const ALL: [Self; 3] = [Self::Claude, Self::Codex, Self::Gemini];

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude CLI",
            Self::Codex => "Codex CLI",
            Self::Gemini => "Gemini CLI",
        }
    }

    pub fn base_url(self) -> &'static str {
        match self {
            Self::Claude => "cli://claude",
            Self::Codex => "cli://codex",
            Self::Gemini => "cli://gemini",
        }
    }

    pub fn parse_allowlisted(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim().trim_end_matches('/').to_lowercase();
        match trimmed.as_str() {
            "cli://claude" | "claude" => Ok(Self::Claude),
            "cli://codex" | "codex" => Ok(Self::Codex),
            "cli://gemini" | "gemini" => Ok(Self::Gemini),
            _ => Err(format!(
                "refusing unapproved local CLI backend '{raw}'; only cli://claude, cli://codex, and cli://gemini are allowed"
            )),
        }
    }
}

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

/// Strictly validate an optional model identifier so it can never smuggle CLI flags.
pub fn validate_model_arg(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return Ok(None);
    }
    if trimmed.len() > 80 {
        return Err("CLI model id is too long (max 80 chars)".into());
    }
    if trimmed.starts_with('-') {
        return Err("CLI model id cannot start with '-'".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
    {
        return Err("CLI model id contains disallowed characters".into());
    }
    Ok(Some(trimmed.to_owned()))
}

/// Build fixed, non-shell CLI arguments. Prompt always flows over `stdin`.
pub fn build_cli_args(backend: CliBackend, model: Option<&str>) -> Vec<String> {
    match backend {
        CliBackend::Claude => {
            let mut args = vec!["-p".into(), "--output-format".into(), "text".into()];
            if let Some(m) = model {
                args.push("--model".into());
                args.push(m.to_owned());
            }
            args
        }
        CliBackend::Codex => {
            // Put `-m <model>` BEFORE positional `-` so CLI flag parsing never rejects it.
            let mut args = vec!["exec".into()];
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.to_owned());
            }
            args.push("-".into());
            args
        }
        CliBackend::Gemini => {
            let mut args = vec!["-p".into(), String::new()];
            if let Some(m) = model {
                args.push("-m".into());
                args.push(m.to_owned());
            }
            args
        }
    }
}

/// Render chat messages into one plain-text transcript sent over `stdin`.
pub fn format_messages_as_prompt(messages: &[Value]) -> String {
    let mut parts = Vec::with_capacity(messages.len());
    for msg in messages {
        let role = msg
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user")
            .to_uppercase();
        let text = match msg.get("content") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        };
        if !text.trim().is_empty() {
            parts.push(format!("[{role}]\n{}", text.trim()));
        }
    }
    parts.join("\n\n")
}

/// Resolved launch target — always a direct executable, NEVER a shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCliLaunch {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

/// Parse an npm-generated Windows `.cmd` shim (e.g. `claude.cmd`) to find the
/// underlying JS script path so we can spawn `node.exe` directly without `cmd.exe`.
/// Rejects drive-rooted paths, UNC prefixes, parent traversal, and symlinks
/// escaping `shim_dir`.
pub fn parse_npm_cmd_shim_script(shim_dir: &Path, shim_text: &str) -> Option<PathBuf> {
    let canonical_root = shim_dir.canonicalize().ok()?;
    for line in shim_text.lines() {
        let trimmed = line.trim();
        if !trimmed.contains("%dp0%") && !trimmed.contains("%~dp0") {
            continue;
        }
        let mut rest = trimmed;
        while let Some(start) = rest.find('"') {
            let after = &rest[start + 1..];
            let Some(end) = after.find('"') else { break };
            let token = &after[..end];
            let stripped = token
                .strip_prefix("%dp0%\\")
                .or_else(|| token.strip_prefix("%~dp0\\"));
            if let Some(rel_raw) = stripped {
                if (rel_raw.ends_with(".js") || rel_raw.ends_with(".mjs") || rel_raw.ends_with(".cjs"))
                    && !rel_raw.starts_with('\\')
                    && !rel_raw.starts_with('/')
                    && !rel_raw.contains(':')
                {
                    // Shims use backslashes, which only Windows reads as separators.
                    let rel_path: PathBuf = rel_raw.split(['\\', '/']).collect();
                    let all_normal = rel_path
                        .components()
                        .all(|c| matches!(c, std::path::Component::Normal(_)));
                    if all_normal {
                        let candidate = shim_dir.join(rel_path);
                        if candidate.is_file() {
                            if let Ok(canonical_target) = candidate.canonicalize() {
                                if canonical_target.starts_with(&canonical_root) {
                                    return Some(canonical_target);
                                }
                            }
                        }
                    }
                }
            }
            rest = &after[end + 1..];
        }
    }
    None
}

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Locate an allowlisted CLI binary strictly on PATH without invoking any shell.
pub fn resolve_cli_launch(backend: CliBackend) -> Option<ResolvedCliLaunch> {
    let bin = backend.id();
    #[cfg(windows)]
    {
        let exe_name = format!("{bin}.exe");
        if let Some(exe) = find_in_path(&[&exe_name]) {
            return Some(ResolvedCliLaunch {
                program: exe,
                prefix_args: Vec::new(),
            });
        }
        let cmd_name = format!("{bin}.cmd");
        if let Some(cmd_path) = find_in_path(&[&cmd_name]) {
            let dir = cmd_path.parent()?;
            let text = std::fs::read_to_string(&cmd_path).ok()?;
            let script = parse_npm_cmd_shim_script(dir, &text)?;
            let node = dir
                .join("node.exe")
                .is_file()
                .then(|| dir.join("node.exe"))
                .or_else(|| find_in_path(&["node.exe"]))?;
            return Some(ResolvedCliLaunch {
                program: node,
                prefix_args: vec![script.to_string_lossy().into_owned()],
            });
        }
        None
    }
    #[cfg(not(windows))]
    {
        let exe = find_in_path(&[bin])?;
        Some(ResolvedCliLaunch {
            program: exe,
            prefix_args: Vec::new(),
        })
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Read-only presence check for known CLI config directories (never reads tokens).
fn detect_auth_hint(backend: CliBackend) -> (bool, String) {
    let Some(home) = home_dir() else {
        return (false, "Could not inspect home directory".into());
    };
    match backend {
        CliBackend::Claude => {
            let has = home.join(".claude").exists() || home.join(".claude.json").exists();
            (
                has,
                if has {
                    "Claude CLI config detected (~/.claude)".into()
                } else {
                    "Run `claude` in a terminal to sign in first".into()
                },
            )
        }
        CliBackend::Codex => {
            let codex_home = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            let has = codex_home.join("auth.json").exists() || codex_home.exists();
            (
                has,
                if has {
                    "Codex CLI config detected".into()
                } else {
                    "Run `codex login` in a terminal to sign in first".into()
                },
            )
        }
        CliBackend::Gemini => {
            let has = home.join(".gemini").exists();
            (
                has,
                if has {
                    "Gemini CLI config detected (~/.gemini)".into()
                } else {
                    "Run `gemini` in a terminal to sign in first".into()
                },
            )
        }
    }
}

/// Read-only discovery of installed allowlisted local CLI backends.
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

/// RAII guard ensuring `CancellationRegistry::release` always fires on return, cancel, or drop.
struct CancelGuard<'a> {
    registry: &'a CancellationRegistry,
    id: Option<String>,
}

impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.as_deref() {
            self.registry.release(id);
        }
    }
}

/// Incremental UTF-8 decoder that buffers incomplete trailing multi-byte sequences
/// across `read(&mut buf)` chunk boundaries so characters (`→`, `—`, CJK, emoji)
/// are never split into replacement glyphs.
pub fn decode_utf8_chunk(pending: &mut Vec<u8>, incoming: &[u8], flush_eof: bool) -> String {
    pending.extend_from_slice(incoming);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    out.push_str(std::str::from_utf8(&pending[..valid_up_to]).unwrap_or_default());
                }
                match err.error_len() {
                    Some(bad_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid_up_to + bad_len);
                    }
                    None => {
                        pending.drain(..valid_up_to);
                        if flush_eof && !pending.is_empty() {
                            out.push('\u{FFFD}');
                            pending.clear();
                        }
                        break;
                    }
                }
            }
        }
    }
    out
}

/// Spawn one allowlisted local CLI subprocess, stream stdout to `sender`,
/// and kill the child immediately if `cancellations` aborts or timeout fires.
pub async fn run_cli_chat(
    request: &ProviderRequest,
    cancellations: &CancellationRegistry,
    sender: Option<&UnboundedSender<ProviderChunk>>,
) -> Result<ProviderResponse, ProviderError> {
    let backend = CliBackend::parse_allowlisted(&request.config.base_url)
        .map_err(ProviderError::Config)?;
    let model = validate_model_arg(&request.config.selected_model)
        .map_err(ProviderError::Config)?;
    let launch = resolve_cli_launch(backend).ok_or_else(|| {
        ProviderError::Config(format!(
            "{} is not installed on PATH. Install it and sign in before using this provider.",
            backend.label()
        ))
    })?;

    let prompt = format_messages_as_prompt(&request.messages);
    if prompt.trim().is_empty() {
        return Err(ProviderError::Config("Prompt cannot be empty.".into()));
    }

    let req_id = request.request_id.clone();
    let token = req_id
        .as_deref()
        .map(|id| cancellations.register(id))
        .unwrap_or_default();
    let _cancel_guard = CancelGuard {
        registry: cancellations,
        id: req_id.clone(),
    };

    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.prefix_args);
    cmd.args(build_cli_args(backend, model.as_deref()));
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| ProviderError::Config(format!("Could not start {}: {e}", backend.label())))?;

    // Write prompt over stdin in a concurrent task so large prompts (>64 KB)
    // can never deadlock against stdout/stderr buffers and stay cancellable.
    let mut stdin_opt = child.stdin.take();
    let prompt_bytes = prompt.into_bytes();
    let stdin_task = tokio::spawn(async move {
        if let Some(mut stdin) = stdin_opt.take() {
            let res = stdin.write_all(&prompt_bytes).await;
            let _ = stdin.shutdown().await;
            return res;
        }
        Ok(())
    });

    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut err) = stderr {
            let _ = err.take(8192).read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).trim().to_owned()
    });

    let mut collected = String::new();
    let mut pending_utf8 = Vec::new();
    let mut buf = [0u8; 4096];
    let deadline = tokio::time::sleep(CLI_TIMEOUT);
    tokio::pin!(deadline);

    let read_outcome: Result<(), ProviderError> = loop {
        tokio::select! {
            _ = token.cancelled() => {
                stdin_task.abort();
                let _ = child.kill().await;
                break Err(ProviderError::Cancelled);
            }
            _ = &mut deadline => {
                stdin_task.abort();
                let _ = child.kill().await;
                break Err(ProviderError::Timeout);
            }
            read_res = async {
                match stdout.as_mut() {
                    Some(out) => out.read(&mut buf).await,
                    None => Ok(0),
                }
            } => {
                match read_res {
                    Ok(0) => {
                        let tail = decode_utf8_chunk(&mut pending_utf8, &[], true);
                        if !tail.is_empty() {
                            if collected.len() + tail.len() <= MAX_OUTPUT_BYTES {
                                collected.push_str(&tail);
                            }
                            if request.stream {
                                if let Some(tx) = sender {
                                    let _ = tx.send(ProviderChunk {
                                        request_id: req_id.clone(),
                                        kind: "text".into(),
                                        delta: tail,
                                    });
                                }
                            }
                        }
                        break Ok(());
                    }
                    Ok(n) => {
                        let chunk_text = decode_utf8_chunk(&mut pending_utf8, &buf[..n], false);
                        if !chunk_text.is_empty() {
                            if collected.len() + chunk_text.len() <= MAX_OUTPUT_BYTES {
                                collected.push_str(&chunk_text);
                            }
                            if request.stream {
                                if let Some(tx) = sender {
                                    let _ = tx.send(ProviderChunk {
                                        request_id: req_id.clone(),
                                        kind: "text".into(),
                                        delta: chunk_text,
                                    });
                                }
                            }
                        }
                    }
                    Err(e) => {
                        stdin_task.abort();
                        let _ = child.kill().await;
                        break Err(ProviderError::Stream {
                            message: format!("{} stream read error: {e}", backend.label()),
                            status: None,
                        });
                    }
                }
            }
        }
    };

    read_outcome?;

    // Guard child.wait() under the exact same deadline + cancellation token
    let status = tokio::select! {
        _ = token.cancelled() => {
            stdin_task.abort();
            let _ = child.kill().await;
            return Err(ProviderError::Cancelled);
        }
        _ = &mut deadline => {
            stdin_task.abort();
            let _ = child.kill().await;
            return Err(ProviderError::Timeout);
        }
        wait_res = child.wait() => {
            wait_res.map_err(|e| ProviderError::Config(format!("{} process wait failed: {e}", backend.label())))?
        }
    };

    let stdin_res = stdin_task.await.ok();
    let err_text = stderr_task.await.unwrap_or_default();
    if !status.success() {
        let detail = if err_text.is_empty() {
            format!("{} exited with status {status}", backend.label())
        } else {
            format!("{} failed: {err_text}", backend.label())
        };
        return Err(ProviderError::Config(detail));
    }
    if let Some(Err(io_err)) = stdin_res {
        if io_err.kind() != std::io::ErrorKind::BrokenPipe {
            return Err(ProviderError::Config(format!(
                "{} failed while reading prompt: {io_err}",
                backend.label()
            )));
        }
    }

    Ok(ProviderResponse {
        text: collected.trim().to_owned(),
        reasoning: String::new(),
        usage: None,
        finish_reason: Some("stop".into()),
        tool_calls: Vec::new(),
        assistant_message: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn allowlist_accepts_only_claude_codex_gemini_and_blocks_arbitrary_paths() {
        assert_eq!(CliBackend::parse_allowlisted("cli://claude").unwrap(), CliBackend::Claude);
        assert_eq!(CliBackend::parse_allowlisted("cli://codex").unwrap(), CliBackend::Codex);
        assert_eq!(CliBackend::parse_allowlisted("cli://gemini").unwrap(), CliBackend::Gemini);
        assert!(CliBackend::parse_allowlisted("cli://bash").is_err());
        assert!(CliBackend::parse_allowlisted("cmd.exe /c dir").is_err());
        assert!(CliBackend::parse_allowlisted("C:\\Windows\\System32\\calc.exe").is_err());
        assert!(CliBackend::parse_allowlisted("cli://claude;whoami").is_err());
        assert!(CliBackend::parse_allowlisted("https://api.openai.com/v1").is_err());
    }

    #[test]
    fn model_arg_rejects_flags_and_shell_metacharacters() {
        assert_eq!(validate_model_arg("").unwrap(), None);
        assert_eq!(validate_model_arg("default").unwrap(), None);
        assert_eq!(validate_model_arg("claude-sonnet-4-5").unwrap().as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(validate_model_arg("gemini-2.5-pro").unwrap().as_deref(), Some("gemini-2.5-pro"));
        assert!(validate_model_arg("--dangerously-skip-permissions").is_err());
        assert!(validate_model_arg("model && whoami").is_err());
        assert!(validate_model_arg("model$(id)").is_err());
        assert!(validate_model_arg("model|cat").is_err());
    }

    #[test]
    fn build_cli_args_passes_no_prompt_in_argv_and_formats_transcript_for_stdin() {
        let args = build_cli_args(CliBackend::Claude, Some("sonnet"));
        assert_eq!(args, vec!["-p", "--output-format", "text", "--model", "sonnet"]);
        let codex = build_cli_args(CliBackend::Codex, Some("o3"));
        assert_eq!(codex, vec!["exec", "-m", "o3", "-"]);

        let prompt = format_messages_as_prompt(&[
            json!({ "role": "system", "content": "Be concise." }),
            json!({ "role": "user", "content": "Analyze BTCUSDT" }),
        ]);
        assert!(prompt.contains("[SYSTEM]\nBe concise."));
        assert!(prompt.contains("[USER]\nAnalyze BTCUSDT"));
    }

    #[test]
    fn npm_cmd_shim_parser_resolves_script_without_traversal_or_shell() {
        let dir = tempdir().unwrap();
        let script = dir.path().join("node_modules").join("demo").join("cli.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, "console.log('ok')").unwrap();
        let shim = "@ECHO off\r\n\"%_prog%\" \"%dp0%\\node_modules\\demo\\cli.js\" %*\r\n";
        let resolved = parse_npm_cmd_shim_script(dir.path(), shim);
        assert_eq!(resolved, script.canonicalize().ok());

        // Reject parent traversal, drive-rooted, and UNC escape attempts
        assert_eq!(parse_npm_cmd_shim_script(dir.path(), "\"%_prog%\" \"%dp0%\\..\\evil.js\" %*"), None);
        assert_eq!(parse_npm_cmd_shim_script(dir.path(), "\"%_prog%\" \"%dp0%\\C:\\evil.js\" %*"), None);
        assert_eq!(parse_npm_cmd_shim_script(dir.path(), "\"%_prog%\" \"%dp0%\\\\host\\share\\evil.js\" %*"), None);
    }

    #[test]
    fn utf8_streaming_decoder_preserves_multibyte_chars_across_boundaries() {
        let bytes = "BTC → 95k — strong · 🚀".as_bytes();
        let mut pending = Vec::new();
        let mut out = String::new();
        for chunk in bytes.chunks(2) {
            out.push_str(&decode_utf8_chunk(&mut pending, chunk, false));
        }
        out.push_str(&decode_utf8_chunk(&mut pending, &[], true));
        assert_eq!(out, "BTC → 95k — strong · 🚀");
    }

    #[tokio::test]
    async fn run_cli_chat_refuses_unapproved_backend_before_spawning() {
        let cancellations = CancellationRegistry::new();
        let req = ProviderRequest {
            request_id: Some("req-bad".into()),
            config: crate::provider::ProviderConfig {
                base_url: "cli://powershell".into(),
                api_format: "local_cli".into(),
                selected_model: "default".into(),
                ..Default::default()
            },
            messages: vec![json!({ "role": "user", "content": "hi" })],
            ..Default::default()
        };
        let err = run_cli_chat(&req, &cancellations, None).await.unwrap_err();
        assert!(err.to_string().contains("refusing unapproved local CLI backend"));
    }
}
