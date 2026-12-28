use serde_json::json;
use tempfile::tempdir;

use crate::provider::{CancellationRegistry, ProviderRequest};

use super::*;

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
