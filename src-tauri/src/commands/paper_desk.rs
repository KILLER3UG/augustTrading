//! `paper_desk_status` — the read-only paper desk card's one read.
//!
//! The quant desk (`quant/paper_desk.py` › `write_status_file`) writes one
//! JSON file; the app only reads it. Nothing here runs Python, spawns a
//! process or touches the SQLite ledger.
//!
//! Path choice: `AUGUST_PAPER_DESK_STATUS`, else `AUGUST_QUANT_STATE` (the
//! folder `quant/paths.py` writes to), else `quant/state/` in the active
//! checkout (`repo_root`: `AUGUSTTRADING_REPO`, or the installed app's own
//! clone). With none of them there is nothing to read and the answer is `Ok(None)`; a path that does not
//! exist is `Ok(None)` too, so the card simply does not render. A file that is
//! present but unreadable, oversized or not JSON is an error; the card logs it
//! and stays hidden.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use tauri::State;

use crate::selfhost::SelfHost;

/// Largest status file this command will read. The status JSON of four curves
/// is a few KB; a megabyte is already generous.
pub const MAX_STATUS_BYTES: u64 = 1024 * 1024;

const STATUS_ENV: &str = "AUGUST_PAPER_DESK_STATUS";
const STATE_ENV: &str = "AUGUST_QUANT_STATE";
const STATUS_DIR_PARTS: [&str; 2] = ["quant", "state"];
const STATUS_FILE_NAME: &str = "paper_desk_status.json";

fn non_blank(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

/// The status file path, from the two environment values and the checkout (pure, tested).
///
/// - `AUGUST_PAPER_DESK_STATUS` (trimmed) wins when non-blank;
/// - else `<AUGUST_QUANT_STATE>/paper_desk_status.json` when non-blank;
/// - else `<checkout>/quant/state/paper_desk_status.json` when there is one;
/// - else `None` — the app reads no file.
pub fn resolve_status_path(
    status_env: Option<&str>,
    state_env: Option<&str>,
    repo: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(path) = non_blank(status_env.map(str::to_owned)) {
        return Some(PathBuf::from(path));
    }
    if let Some(dir) = non_blank(state_env.map(str::to_owned)) {
        return Some(PathBuf::from(dir).join(STATUS_FILE_NAME));
    }
    let mut path = repo?.to_path_buf();
    for part in STATUS_DIR_PARTS {
        path.push(part);
    }
    path.push(STATUS_FILE_NAME);
    Some(path)
}

/// Read and parse one status file (pure over the filesystem, unit-tested).
///
/// - absent → `Ok(None)`;
/// - over `MAX_STATUS_BYTES` → `Err`;
/// - unreadable or non-JSON → `Err` naming the path and the cause.
pub fn read_status_file(path: &Path) -> Result<Option<Value>, String> {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("paper desk status: cannot read {}: {error}", path.display())),
    };
    if !meta.is_file() {
        return Err(format!("paper desk status: {} is not a file", path.display()));
    }
    if meta.len() > MAX_STATUS_BYTES {
        return Err(format!(
            "paper desk status: {} is {} bytes, over the {MAX_STATUS_BYTES} byte limit",
            path.display(),
            meta.len()
        ));
    }
    let text = fs::read_to_string(path)
        .map_err(|error| format!("paper desk status: cannot read {}: {error}", path.display()))?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|error| format!("paper desk status: {} is not valid JSON: {error}", path.display()))?;
    Ok(Some(parsed))
}

/// The whole read: path choice, then the file. `Ok(None)` when there is no
/// path to read or the file is not there.
pub fn load_status(status_env: Option<&str>, state_env: Option<&str>, repo: Option<&Path>) -> Result<Option<Value>, String> {
    let Some(path) = resolve_status_path(status_env, state_env, repo) else {
        return Ok(None);
    };
    read_status_file(&path)
}

/// The Tauri command: read-only, never runs Python.
#[tauri::command]
pub fn paper_desk_status(host: State<'_, SelfHost>) -> Result<Option<Value>, String> {
    let status_env = std::env::var(STATUS_ENV).ok();
    let state_env = std::env::var(STATE_ENV).ok();
    load_status(status_env.as_deref(), state_env.as_deref(), super::repo::repo_root(&host).as_deref())
}

#[cfg(test)]
mod tests {
    use super::{load_status, read_status_file, resolve_status_path, MAX_STATUS_BYTES};
    use serde_json::json;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "august-paper-desk-status-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn explicit_status_env_wins_over_the_repo_path() {
        let explicit = resolve_status_path(Some(" C:/tmp/status.json "), Some("C:/state"), Some(Path::new("C:/repo")));
        assert_eq!(explicit, Some(PathBuf::from("C:/tmp/status.json")));
    }

    #[test]
    fn the_quant_state_env_wins_over_the_checkout() {
        let moved = resolve_status_path(None, Some(" C:/state "), Some(Path::new("C:/repo")));
        assert_eq!(moved, Some(PathBuf::from("C:/state").join("paper_desk_status.json")));
    }

    #[test]
    fn the_checkout_resolves_the_quant_state_file() {
        let from_repo = resolve_status_path(None, None, Some(Path::new("C:/Dev/augustTrading")));
        assert_eq!(
            from_repo,
            Some(PathBuf::from("C:/Dev/augustTrading").join("quant").join("state").join("paper_desk_status.json"))
        );
        let blank = resolve_status_path(Some("   "), Some(" "), Some(Path::new("C:/Dev/augustTrading")));
        assert_eq!(
            blank,
            Some(PathBuf::from("C:/Dev/augustTrading").join("quant").join("state").join("paper_desk_status.json")),
            "blank env values fall through to the checkout"
        );
    }

    #[test]
    fn neither_env_set_means_no_file() {
        assert_eq!(resolve_status_path(None, None, None), None);
        assert_eq!(resolve_status_path(Some(""), Some("  "), None), None);
        assert_eq!(load_status(Some(" "), Some(""), None), Ok(None));
    }

    #[test]
    fn absent_file_is_none() {
        let dir = scratch("absent");
        let missing = dir.join("paper_desk_status.json");
        assert_eq!(read_status_file(&missing), Ok(None));
        assert_eq!(load_status(Some(missing.to_str().unwrap()), None, None), Ok(None));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn valid_json_is_returned_whole() {
        let dir = scratch("valid");
        let file = dir.join("paper_desk_status.json");
        fs::write(&file, r#"{"initialized":true,"generated_utc":"2026-12-21T00:35:00Z"}"#).unwrap();
        let got = read_status_file(&file).unwrap().unwrap();
        assert_eq!(got["initialized"], json!(true));
        assert_eq!(got["generated_utc"], json!("2026-12-21T00:35:00Z"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_json_content_is_an_error() {
        let dir = scratch("garbage");
        let file = dir.join("paper_desk_status.json");
        fs::write(&file, "not json at all").unwrap();
        let err = read_status_file(&file).unwrap_err();
        assert!(err.contains("not valid JSON"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn files_over_one_megabyte_are_refused() {
        let dir = scratch("oversize");
        let file = dir.join("paper_desk_status.json");
        let padding = "x".repeat(MAX_STATUS_BYTES as usize + 1);
        fs::write(&file, format!("{{\"pad\":\"{padding}\"}}")).unwrap();
        let err = read_status_file(&file).unwrap_err();
        assert!(err.contains("over the"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_directory_in_place_of_the_file_is_an_error() {
        let dir = scratch("dir");
        let folder = dir.join("paper_desk_status.json");
        fs::create_dir_all(&folder).unwrap();
        let err = read_status_file(&folder).unwrap_err();
        assert!(err.contains("not a file"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
