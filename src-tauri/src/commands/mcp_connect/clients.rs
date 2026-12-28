//! Where each AI app keeps its MCP settings.

use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigFormat {
    JsonMcpServers,
    CodexToml,
}

#[derive(Clone, Debug)]
pub struct ClientSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub config_path: PathBuf,
    pub detect_dir: PathBuf,
    pub format: ConfigFormat,
}

fn non_empty_env(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub(super) fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        non_empty_env("USERPROFILE").or_else(|| non_empty_env("HOME"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        non_empty_env("HOME").or_else(|| non_empty_env("USERPROFILE"))
    }
}

pub(super) fn appdata_dir(home: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        non_empty_env("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming"))
    }
    #[cfg(target_os = "macos")]
    {
        home.join("Library").join("Application Support")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        non_empty_env("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"))
    }
}

/// Antigravity's `mcp_config.json`: `~/.gemini/config/`, or the older `~/.gemini/antigravity/` when
/// only that file exists.
fn resolve_antigravity_paths(home: &Path) -> (PathBuf, PathBuf) {
    let modern_dir = home.join(".gemini").join("config");
    let modern_cfg = modern_dir.join("mcp_config.json");
    let legacy_dir = home.join(".gemini").join("antigravity");
    let legacy_cfg = legacy_dir.join("mcp_config.json");
    if !modern_cfg.exists() && legacy_cfg.exists() {
        return (legacy_cfg, legacy_dir);
    }
    let detect_dir = if modern_dir.exists() { modern_dir } else { legacy_dir };
    (modern_cfg, detect_dir)
}

pub fn build_client_specs(home: &Path, appdata: &Path) -> Vec<ClientSpec> {
    build_client_specs_with_codex_home(home, appdata, non_empty_env("CODEX_HOME").as_deref())
}

pub fn build_client_specs_with_codex_home(
    home: &Path,
    appdata: &Path,
    codex_home: Option<&Path>,
) -> Vec<ClientSpec> {
    let (agy_cfg, agy_detect) = resolve_antigravity_paths(home);
    let codex_dir = codex_home
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let gemini_settings = home.join(".gemini").join("settings.json");

    vec![
        ClientSpec {
            id: "claude",
            label: "Claude Code",
            config_path: home.join(".claude.json"),
            detect_dir: home.join(".claude"),
            format: ConfigFormat::JsonMcpServers,
        },
        ClientSpec {
            id: "claude_desktop",
            label: "Claude Desktop",
            config_path: appdata.join("Claude").join("claude_desktop_config.json"),
            detect_dir: appdata.join("Claude"),
            format: ConfigFormat::JsonMcpServers,
        },
        ClientSpec {
            id: "antigravity",
            label: "Antigravity",
            config_path: agy_cfg,
            detect_dir: agy_detect,
            format: ConfigFormat::JsonMcpServers,
        },
        ClientSpec {
            id: "codex",
            label: "Codex CLI",
            config_path: codex_dir.join("config.toml"),
            detect_dir: codex_dir,
            format: ConfigFormat::CodexToml,
        },
        ClientSpec {
            id: "cursor",
            label: "Cursor",
            config_path: home.join(".cursor").join("mcp.json"),
            detect_dir: home.join(".cursor"),
            format: ConfigFormat::JsonMcpServers,
        },
        ClientSpec {
            id: "gemini",
            label: "Gemini CLI",
            config_path: gemini_settings.clone(),
            // Do NOT use bare `~/.gemini`: Antigravity creates `~/.gemini/`, which would falsely flag Gemini CLI.
            detect_dir: gemini_settings,
            format: ConfigFormat::JsonMcpServers,
        },
        ClientSpec {
            id: "lmstudio",
            label: "LM Studio",
            config_path: home.join(".lmstudio").join("mcp.json"),
            detect_dir: home.join(".lmstudio"),
            format: ConfigFormat::JsonMcpServers,
        },
    ]
}
