//! One-click MCP client detection & safe config installer for August Trading.
//!
//! Lets the trader open the Agent/MCP hub, pick their preferred AI environment
//! (Claude Code, Claude Desktop, Antigravity, Codex CLI, Cursor, Gemini CLI,
//! LM Studio), automatically start the local bridge if off, and register
//! August's `august-mcp` stdio server safely:
//!   - NEVER deletes or overwrites unrelated keys, existing MCP servers, or
//!     custom fields (`env`, `timeout`, `autoApprove`, etc.) on `august`.
//!   - Refuses to overwrite if an existing config cannot be read (e.g. file lock,
//!     permission error, or non-UTF-8 encoding) or parsed cleanly.
//!   - Creates a collision-free nanosecond `.bak` copy before modifying an existing file.
//!   - Writes to a unique temp file and restores from backup if replacement fails.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::State;

use august_runtime::agent_bridge::{first_native_client, ConfigureOptions};

use crate::commands::agent_bridge::native_client_candidates;
use crate::state::AppState;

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

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        non_empty_env("USERPROFILE").or_else(|| non_empty_env("HOME"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        non_empty_env("HOME").or_else(|| non_empty_env("USERPROFILE"))
    }
}

fn appdata_dir(home: &Path) -> PathBuf {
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

/// Resolve Antigravity's `mcp_config.json` path: modern installs use
/// `~/.gemini/config/mcp_config.json`; fall back to the legacy
/// `~/.gemini/antigravity/mcp_config.json` only when that file already exists
/// and the modern file does not.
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

fn is_script_client(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.ends_with(".cjs") || lower.ends_with(".js")
}

fn mcp_command_entry(mcp_path: &str) -> (String, Vec<String>) {
    if is_script_client(mcp_path) {
        ("node".to_owned(), vec![mcp_path.to_owned()])
    } else {
        (mcp_path.to_owned(), Vec::new())
    }
}

fn strip_utf8_bom(s: &str) -> &str {
    s.strip_prefix('\u{feff}').unwrap_or(s)
}

/// Strip a TOML `# ...` comment outside single/double quotes.
fn strip_toml_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_double => escaped = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '#' if !in_double && !in_single => return &line[..idx],
            _ => {}
        }
    }
    line
}

#[derive(Debug, PartialEq, Eq)]
enum TomlSectionHeader {
    Table(Vec<String>),
    ArrayOfTables,
}

/// Parse a TOML section header: `[table]` or `[[array_of_tables]]`.
/// Recognizing `[[...]]` is critical so merging never deletes array-of-tables sections.
fn parse_toml_section_header(line: &str) -> Option<TomlSectionHeader> {
    let clean = strip_toml_comment(line).trim();
    if clean.starts_with("[[") && clean.ends_with("]]") && clean.len() > 4 {
        return Some(TomlSectionHeader::ArrayOfTables);
    }
    if !clean.starts_with('[') || !clean.ends_with(']') || clean.starts_with("[[") {
        return None;
    }
    let inner = clean[1..clean.len() - 1].trim();
    if inner.is_empty() {
        return None;
    }
    let parts = inner
        .split('.')
        .map(|seg| {
            let t = seg.trim();
            t.strip_prefix('"')
                .and_then(|x| x.strip_suffix('"'))
                .or_else(|| t.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')))
                .unwrap_or(t)
                .to_owned()
        })
        .collect::<Vec<_>>();
    Some(TomlSectionHeader::Table(parts))
}

fn is_august_mcp_header(parts: &[String]) -> bool {
    parts.len() == 2 && parts[0] == "mcp_servers" && parts[1] == "august"
}

fn is_mcp_servers_header(parts: &[String]) -> bool {
    parts.len() == 1 && parts[0] == "mcp_servers"
}

/// Split a TOML key (left-hand side of `=`) into normalized unquoted segments,
/// handling spaces and quoted segments like `mcp_servers . "august" . command`.
fn parse_toml_key_parts(lhs: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in lhs.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_double => escaped = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '.' if !in_double && !in_single => {
                parts.push(current.trim().to_owned());
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    let tail = current.trim();
    if !tail.is_empty() {
        parts.push(tail.to_owned());
    }
    parts
}

fn toml_key_parts(line: &str) -> Option<(Vec<String>, &str)> {
    let clean = strip_toml_comment(line).trim();
    if clean.is_empty() || clean.starts_with('[') {
        return None;
    }
    let (lhs, rhs) = clean.split_once('=')?;
    let parts = parse_toml_key_parts(lhs);
    if parts.is_empty() {
        return None;
    }
    Some((parts, rhs.trim()))
}

fn is_august_inline_or_dotted_key(in_mcp_servers: bool, parts: &[String]) -> bool {
    (in_mcp_servers && parts.first().is_some_and(|p| p == "august"))
        || (parts.len() >= 2 && parts[0] == "mcp_servers" && parts[1] == "august")
}

/// Quote-aware scan for unclosed multiline string delimiters (`"""` or `'''`)
/// on an already-comment-stripped TOML line. Literal `'"""'` never latches.
fn update_multiline_state(uncommented: &str, in_multiline: &mut Option<&'static str>) {
    let bytes = uncommented.as_bytes();
    let mut i = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    while i < bytes.len() {
        if let Some(delim) = *in_multiline {
            if uncommented[i..].starts_with(delim) {
                *in_multiline = None;
                i += 3;
                continue;
            }
            if delim == "\"\"\"" && bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if in_double {
            if bytes[i] == b'\\' {
                escaped = true;
            } else if bytes[i] == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_single {
            if bytes[i] == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if uncommented[i..].starts_with("\"\"\"") {
            *in_multiline = Some("\"\"\"");
            i += 3;
            continue;
        }
        if uncommented[i..].starts_with("'''") {
            *in_multiline = Some("'''");
            i += 3;
            continue;
        }
        if bytes[i] == b'"' {
            in_double = true;
        } else if bytes[i] == b'\'' {
            in_single = true;
        }
        i += 1;
    }
}

/// Net `[` minus `]` delta outside string literals on an uncommented TOML line.
fn bracket_depth_delta(uncommented: &str) -> i32 {
    let mut depth = 0i32;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in uncommented.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_double => escaped = true,
            '"' if !in_single => in_double = !in_double,
            '\'' if !in_double => in_single = !in_single,
            '[' if !in_double && !in_single => depth += 1,
            ']' if !in_double && !in_single => depth -= 1,
            _ => {}
        }
    }
    depth
}

fn is_json_connected_str(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(strip_utf8_bom(raw)) else { return false };
    val.get("mcpServers")
        .and_then(Value::as_object)
        .is_some_and(|servers| servers.contains_key("august"))
}

fn is_toml_connected_str(raw: &str) -> bool {
    let mut in_multiline: Option<&'static str> = None;
    let mut in_mcp_servers = false;
    for line in strip_utf8_bom(raw).lines() {
        if let Some(delim) = in_multiline {
            if line.contains(delim) {
                in_multiline = None;
            }
            continue;
        }
        let uncommented = strip_toml_comment(line);
        if let Some(hdr) = parse_toml_section_header(line) {
            match hdr {
                TomlSectionHeader::Table(parts) => {
                    if is_august_mcp_header(&parts) {
                        return true;
                    }
                    in_mcp_servers = is_mcp_servers_header(&parts);
                }
                TomlSectionHeader::ArrayOfTables => {
                    in_mcp_servers = false;
                }
            }
        } else if let Some((parts, _)) = toml_key_parts(line) {
            if is_august_inline_or_dotted_key(in_mcp_servers, &parts) {
                return true;
            }
        }
        update_multiline_state(uncommented, &mut in_multiline);
    }
    false
}

fn is_json_connected(path: &Path) -> bool {
    fs::read_to_string(path).is_ok_and(|raw| is_json_connected_str(&raw))
}

fn is_toml_connected(path: &Path) -> bool {
    fs::read_to_string(path).is_ok_and(|raw| is_toml_connected_str(&raw))
}

fn detect_client_status(spec: &ClientSpec) -> Value {
    let installed = spec.detect_dir.exists() || spec.config_path.exists();
    let connected = match spec.format {
        ConfigFormat::JsonMcpServers => is_json_connected(&spec.config_path),
        ConfigFormat::CodexToml => is_toml_connected(&spec.config_path),
    };
    json!({
        "id": spec.id,
        "label": spec.label,
        "installed": installed,
        "connected": connected,
        "configPath": spec.config_path.display().to_string(),
        "format": match spec.format {
            ConfigFormat::JsonMcpServers => "json",
            ConfigFormat::CodexToml => "toml",
        },
    })
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn backup_if_exists(path: &Path) -> Result<Option<PathBuf>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let nanos = now_nanos();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config");
    let bak = path.with_file_name(format!("{file_name}.august-{nanos}.bak"));
    fs::copy(path, &bak).map_err(|e| format!("failed to back up {}: {e}", path.display()))?;
    Ok(Some(bak))
}

fn safe_write_with_restore(path: &Path, content: &str, backup: Option<&Path>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create directory {}: {e}", parent.display()))?;
    }
    let tmp = path.with_file_name(format!(
        ".august-tmp-{}-{}.tmp",
        std::process::id(),
        now_nanos()
    ));
    fs::write(&tmp, content).map_err(|e| format!("failed to write temp config {}: {e}", tmp.display()))?;

    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }

    if path.exists() {
        if let Err(rm_err) = fs::remove_file(path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("could not replace {} (file may be locked): {rm_err}", path.display()));
        }
        if let Err(rename_err) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            if let Some(bak) = backup {
                let _ = fs::copy(bak, path);
            }
            return Err(format!(
                "failed to install {} (restored from backup): {rename_err}",
                path.display()
            ));
        }
        return Ok(());
    }

    let _ = fs::remove_file(&tmp);
    Err(format!("failed to write {}", path.display()))
}

/// Pure JSON merge preserving every existing key, every other MCP server, and
/// any custom fields (`env`, `timeout`, `autoApprove`, etc.) already on `mcpServers.august`.
pub fn merge_json_mcp_config(existing: Option<&str>, mcp_path: &str) -> Result<String, String> {
    let mut root: Value = match existing.map(strip_utf8_bom).map(str::trim).filter(|s| !s.is_empty()) {
        Some(text) => serde_json::from_str(text)
            .map_err(|e| format!("existing JSON config is invalid (refusing to overwrite): {e}"))?,
        None => Value::Object(Map::new()),
    };
    let obj = root
        .as_object_mut()
        .ok_or("existing JSON config root is not an object (refusing to overwrite)")?;
    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or("existing \"mcpServers\" field is not an object (refusing to overwrite)")?;

    let (cmd, args) = mcp_command_entry(mcp_path);
    match servers.get_mut("august") {
        Some(Value::Object(existing_entry)) => {
            existing_entry.insert("command".to_owned(), json!(cmd));
            existing_entry.insert("args".to_owned(), json!(args));
        }
        _ => {
            servers.insert(
                "august".to_owned(),
                json!({
                    "command": cmd,
                    "args": args,
                }),
            );
        }
    }

    serde_json::to_string_pretty(&root)
        .map(|s| format!("{s}\n"))
        .map_err(|e| e.to_string())
}

fn toml_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Pure TOML merge for Codex `config.toml`: replaces only `[mcp_servers.august]`
/// `command` & `args` (preserving extra keys in `[mcp_servers.august]`, all
/// `[[array_of_tables]]` sections, subtables, BOM, inline comments, and multiline
/// strings). Refuses if `august` is declared via an inline table or dotted key
/// so we never emit duplicate TOML keys.
pub fn merge_codex_toml_config(existing: Option<&str>, mcp_path: &str) -> Result<String, String> {
    let (cmd, args) = mcp_command_entry(mcp_path);
    let args_toml = args
        .iter()
        .map(|a| toml_quote(a))
        .collect::<Vec<_>>()
        .join(", ");
    let base_lines = vec![
        "[mcp_servers.august]".to_owned(),
        format!("command = {}", toml_quote(&cmd)),
        format!("args = [{args_toml}]"),
    ];

    let Some(raw) = existing.map(strip_utf8_bom).filter(|s| !s.trim().is_empty()) else {
        return Ok(format!("{}\n", base_lines.join("\n")));
    };

    let mut out_lines: Vec<String> = Vec::new();
    let mut preserved_august_extras: Vec<String> = Vec::new();
    let mut skipping = false;
    let mut skipping_owned_value = false;
    let mut skipping_array_depth: i32 = 0;
    let mut replaced = false;
    let mut in_mcp_servers = false;
    let mut in_multiline: Option<&'static str> = None;

    let flush_august = |out: &mut Vec<String>, extras: &mut Vec<String>| {
        for l in &base_lines {
            out.push(l.clone());
        }
        // Preserve any non-empty custom keys/comments that were inside `[mcp_servers.august]`.
        while extras.last().is_some_and(|l| l.trim().is_empty()) {
            extras.pop();
        }
        for extra in extras.drain(..) {
            out.push(extra);
        }
    };

    for line in raw.lines() {
        if let Some(delim) = in_multiline {
            if skipping {
                if !skipping_owned_value {
                    preserved_august_extras.push(line.to_owned());
                }
            } else {
                out_lines.push(line.to_owned());
            }
            if line.contains(delim) {
                in_multiline = None;
                if skipping_array_depth == 0 {
                    skipping_owned_value = false;
                }
            }
            continue;
        }

        let uncommented = strip_toml_comment(line);

        if skipping && skipping_array_depth > 0 {
            skipping_array_depth = (skipping_array_depth + bracket_depth_delta(uncommented)).max(0);
            update_multiline_state(uncommented, &mut in_multiline);
            if skipping_array_depth == 0 && in_multiline.is_none() {
                skipping_owned_value = false;
            }
            continue;
        }

        if let Some(hdr) = parse_toml_section_header(line) {
            skipping_owned_value = false;
            skipping_array_depth = 0;
            match hdr {
                TomlSectionHeader::Table(parts) => {
                    if is_august_mcp_header(&parts) {
                        skipping = true;
                        replaced = true;
                        in_mcp_servers = false;
                        continue;
                    }
                    if skipping {
                        skipping = false;
                        flush_august(&mut out_lines, &mut preserved_august_extras);
                        out_lines.push(String::new());
                    }
                    in_mcp_servers = is_mcp_servers_header(&parts);
                }
                TomlSectionHeader::ArrayOfTables => {
                    if skipping {
                        skipping = false;
                        flush_august(&mut out_lines, &mut preserved_august_extras);
                        out_lines.push(String::new());
                    }
                    in_mcp_servers = false;
                }
            }
            out_lines.push(line.to_owned());
            continue;
        }

        if skipping {
            if let Some((parts, rhs)) = toml_key_parts(line) {
                let is_owned = parts.len() == 1 && (parts[0] == "command" || parts[0] == "args");
                if is_owned {
                    skipping_owned_value = true;
                    skipping_array_depth = bracket_depth_delta(rhs).max(0);
                    update_multiline_state(rhs, &mut in_multiline);
                    if skipping_array_depth == 0 && in_multiline.is_none() {
                        skipping_owned_value = false;
                    }
                    continue;
                }
                preserved_august_extras.push(line.to_owned());
            } else if !line.trim().is_empty() {
                preserved_august_extras.push(line.to_owned());
            }
        } else {
            if let Some((parts, _)) = toml_key_parts(line) {
                if is_august_inline_or_dotted_key(in_mcp_servers, &parts) {
                    return Err(
                        "existing Codex config declares mcp_servers.august using inline/dotted syntax (refusing to duplicate key — edit config.toml directly)"
                            .to_owned(),
                    );
                }
            }
            out_lines.push(line.to_owned());
        }

        // Only inspect uncommented TOML text so `# """` comments and `'"""'` never latch multiline mode.
        update_multiline_state(uncommented, &mut in_multiline);
    }

    if skipping {
        flush_august(&mut out_lines, &mut preserved_august_extras);
    } else if !replaced {
        if !out_lines.is_empty() && !out_lines.last().unwrap_or(&String::new()).is_empty() {
            out_lines.push(String::new());
        }
        flush_august(&mut out_lines, &mut preserved_august_extras);
    }

    let mut joined = out_lines.join("\n");
    if !joined.ends_with('\n') {
        joined.push('\n');
    }
    Ok(joined)
}

fn read_existing_strict(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "refusing to overwrite {} because it could not be read cleanly: {e}",
            path.display()
        )),
    }
}

pub fn install_client_config(spec: &ClientSpec, mcp_path: &str) -> Result<Value, String> {
    let existing = read_existing_strict(&spec.config_path)?;
    let already_connected = match (existing.as_deref(), spec.format) {
        (Some(raw), ConfigFormat::JsonMcpServers) => is_json_connected_str(raw),
        (Some(raw), ConfigFormat::CodexToml) => is_toml_connected_str(raw),
        (None, _) => false,
    };
    let merged = match spec.format {
        ConfigFormat::JsonMcpServers => merge_json_mcp_config(existing.as_deref(), mcp_path)?,
        ConfigFormat::CodexToml => merge_codex_toml_config(existing.as_deref(), mcp_path)?,
    };
    let backup = backup_if_exists(&spec.config_path)?;
    safe_write_with_restore(&spec.config_path, &merged, backup.as_deref())?;

    Ok(json!({
        "ok": true,
        "clientId": spec.id,
        "label": spec.label,
        "configPath": spec.config_path.display().to_string(),
        "backupPath": backup.map(|p| p.display().to_string()),
        "alreadyConnected": already_connected,
        "message": format!("Connected {} to August MCP ({}).", spec.label, spec.config_path.display()),
    }))
}

#[tauri::command]
pub fn agent_clients_detect() -> Result<Value, String> {
    let home = home_dir().ok_or("Could not resolve home directory")?;
    let appdata = appdata_dir(&home);
    let specs = build_client_specs(&home, &appdata);
    let clients: Vec<Value> = specs.iter().map(detect_client_status).collect();
    Ok(json!({ "clients": clients }))
}

#[tauri::command]
pub async fn agent_client_connect(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    client_id: String,
) -> Result<Value, String> {
    let home = home_dir().ok_or("Could not resolve home directory")?;
    let appdata = appdata_dir(&home);
    let specs = build_client_specs(&home, &appdata);
    let spec = specs
        .iter()
        .find(|s| s.id == client_id.trim())
        .ok_or_else(|| format!("Unknown MCP client \"{client_id}\""))?;

    // Resolve the binary and validate/merge the config BEFORE mutating bridge
    // state so a missing binary or corrupt config never leaves the bridge half-on.
    let mut status = state.agent_bridge.status().await;
    let mcp_path = first_native_client(native_client_candidates(&app))
        .map(|(mcp, _)| mcp.display().to_string())
        .or_else(|| status.mcp_path.clone())
        .ok_or("Could not locate august-mcp binary; build native clients first.")?;

    let mut out = install_client_config(spec, &mcp_path)?;

    if !status.enabled || !status.listening {
        status = state
            .agent_bridge
            .configure(ConfigureOptions {
                enabled: Some(true),
                scope: None,
                rotate: false,
            })
            .await;
    }

    out["bridgeEnabled"] = json!(status.enabled);
    out["bridgeListening"] = json!(status.listening);
    out["mcpPath"] = json!(mcp_path);
    if !status.listening {
        out["message"] = json!(format!(
            "Saved {} MCP config ({}), but the local bridge is not listening yet — toggle Agent access off and on.",
            spec.label,
            spec.config_path.display()
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_merge_preserves_existing_servers_unrelated_keys_and_custom_august_fields() {
        let existing = "\u{feff}{\n  \"theme\": \"dark\",\n  \"mcpServers\": {\n    \"github\": { \"command\": \"npx\", \"args\": [\"-y\", \"@modelcontextprotocol/server-github\"] },\n    \"august\": { \"command\": \"old-august\", \"args\": [], \"env\": { \"AUGUST_BRIDGE_URL\": \"http://127.0.0.1:9999\" }, \"autoApprove\": [\"august_status\"] }\n  }\n}";
        let merged = merge_json_mcp_config(Some(existing), "C:/app/august-mcp.exe").unwrap();
        let val: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(val["theme"], "dark");
        assert!(val["mcpServers"]["github"].is_object());
        assert_eq!(val["mcpServers"]["august"]["command"], "C:/app/august-mcp.exe");
        assert_eq!(val["mcpServers"]["august"]["args"], json!([]));
        assert_eq!(val["mcpServers"]["august"]["env"]["AUGUST_BRIDGE_URL"], "http://127.0.0.1:9999");
        assert_eq!(val["mcpServers"]["august"]["autoApprove"], json!(["august_status"]));
    }

    #[test]
    fn json_merge_refuses_corrupt_existing_json() {
        let err = merge_json_mcp_config(Some("{ invalid json"), "C:/app/august-mcp.exe").unwrap_err();
        assert!(err.contains("refusing to overwrite"));
    }

    #[test]
    fn codex_toml_merge_preserves_array_of_tables_comments_and_extra_august_keys() {
        let existing = "\u{feff}model = \"o3\" # note with \"\"\" quotes\n\n[mcp_servers.\"august\"] # added earlier\ncommand = \"old-august\"\nargs = []\nstartup_timeout_sec = 45\n\n[[projects]]\npath = \"C:/Dev/augustTrading\"\n\n[features] # beta flags must survive!\nfoo = true\n\n[mcp_servers.august.env]\nFOO = \"bar\"\n";
        let merged = merge_codex_toml_config(Some(existing), "C:\\app\\august-mcp.exe").unwrap();
        assert!(merged.contains("model = \"o3\" # note with \"\"\" quotes"));
        assert!(merged.contains("startup_timeout_sec = 45"), "extra august key lost:\n{merged}");
        assert!(merged.contains("[[projects]]\npath = \"C:/Dev/augustTrading\""), "array of tables lost:\n{merged}");
        assert!(merged.contains("[features] # beta flags must survive!\nfoo = true"));
        assert!(merged.contains("[mcp_servers.august.env]\nFOO = \"bar\""));
        assert!(!merged.contains("old-august"));
        assert_eq!(merged.matches("[mcp_servers.august]").count(), 1, "duplicate table:\n{merged}");
        assert!(merged.contains("command = \"C:\\\\app\\\\august-mcp.exe\""));
    }

    #[test]
    fn codex_toml_refuses_inline_table_duplicate_and_ignores_multiline_fake_header() {
        let inline = "[mcp_servers]\naugust = { command = \"old\", args = [] }\n";
        let err = merge_codex_toml_config(Some(inline), "C:/app/august-mcp.exe").unwrap_err();
        assert!(err.contains("inline/dotted"));

        let quoted_dotted = "mcp_servers . \"august\" . command = \"old\"\n";
        let err2 = merge_codex_toml_config(Some(quoted_dotted), "C:/app/august-mcp.exe").unwrap_err();
        assert!(err2.contains("inline/dotted"));

        let fake_in_multiline = "notes = \"\"\"\n[mcp_servers.august]\n\"\"\"\n";
        assert!(!is_toml_connected_str(fake_in_multiline));
        assert!(is_toml_connected_str("[mcp_servers.august]\ncommand = \"x\"\n"));
    }

    #[test]
    fn codex_toml_replaces_multiline_args_and_handles_literal_triple_quotes() {
        let existing = "quote_lit = '\"\"\"'\n\n[mcp_servers.august]\ncommand = \"node\"\nargs = [\n  \"C:/old/august-mcp.cjs\"\n]\nstartup_timeout_sec = 30\n\n[other]\nk = 1\n";
        let merged = merge_codex_toml_config(Some(existing), "C:/app/august-mcp.exe").unwrap();
        assert!(!merged.contains("august-mcp.cjs"), "stale multiline arg leaked:\n{merged}");
        assert!(merged.contains("startup_timeout_sec = 30"));
        assert!(merged.contains("[other]\nk = 1"));
        assert_eq!(merged.matches("[mcp_servers.august]").count(), 1);
    }

    #[test]
    fn client_detection_avoids_gemini_false_positive_and_honors_codex_home_and_modern_antigravity() {
        let dir = std::env::temp_dir().join(format!("august-mcp-detect-test-{}", now_nanos()));
        let home = dir.join("home");
        let appdata = dir.join("appdata");
        let custom_codex = dir.join("custom-codex");
        fs::create_dir_all(home.join(".gemini").join("config")).unwrap();
        fs::create_dir_all(&custom_codex).unwrap();

        let specs = build_client_specs_with_codex_home(&home, &appdata, Some(&custom_codex));
        let agy = specs.iter().find(|s| s.id == "antigravity").unwrap();
        let gemini = specs.iter().find(|s| s.id == "gemini").unwrap();
        let codex = specs.iter().find(|s| s.id == "codex").unwrap();

        assert_eq!(agy.config_path, home.join(".gemini").join("config").join("mcp_config.json"));
        assert_eq!(detect_client_status(agy)["installed"], true);
        assert_eq!(detect_client_status(gemini)["installed"], false);
        assert_eq!(codex.config_path, custom_codex.join("config.toml"));
        assert_eq!(detect_client_status(codex)["installed"], true);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_refuses_non_utf8_config_without_wiping_it() {
        let dir = std::env::temp_dir().join(format!("august-mcp-utf16-test-{}", now_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = dir.join("mcp_config.json");
        let bad_bytes: [u8; 6] = [0xFF, 0xFE, 0x7B, 0x00, 0x7D, 0x00];
        fs::write(&cfg, bad_bytes).unwrap();

        let spec = ClientSpec {
            id: "antigravity",
            label: "Antigravity",
            config_path: cfg.clone(),
            detect_dir: dir.clone(),
            format: ConfigFormat::JsonMcpServers,
        };
        let err = install_client_config(&spec, "C:/bin/august-mcp.exe").unwrap_err();
        assert!(err.contains("refusing to overwrite"));
        assert_eq!(fs::read(&cfg).unwrap(), bad_bytes);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_creates_backup_and_preserves_peers_on_disk() {
        let dir = std::env::temp_dir().join(format!("august-mcp-connect-test-{}", now_nanos()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = dir.join("mcp_config.json");
        fs::write(&cfg, r#"{"mcpServers":{"existing":{"command":"keep-me","args":[]}}}"#).unwrap();

        let spec = ClientSpec {
            id: "antigravity",
            label: "Antigravity",
            config_path: cfg.clone(),
            detect_dir: dir.clone(),
            format: ConfigFormat::JsonMcpServers,
        };
        let res = install_client_config(&spec, "C:/bin/august-mcp.exe").unwrap();
        assert_eq!(res["ok"], true);
        assert!(res["backupPath"].as_str().is_some());
        let saved: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(saved["mcpServers"]["existing"]["command"], "keep-me");
        assert_eq!(saved["mcpServers"]["august"]["command"], "C:/bin/august-mcp.exe");
        let _ = fs::remove_dir_all(&dir);
    }
}
