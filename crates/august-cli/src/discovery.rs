//! Where the live desk is, and where its store lives.
//!
//! `agent-bridge.json` lookup order (the Node client's, plus the Tauri app):
//! 1. `AUGUST_BRIDGE_URL` + `AUGUST_BRIDGE_TOKEN`;
//! 2. `AUGUST_BRIDGE_CONFIG=<file>`, alone;
//! 3. `../agent-bridge.json` beside the executable (the installed copy under
//!    `<appData>/agent/`) and every app folder in [`APP_DIRS`] under the
//!    platform's app-data roots — the newest config that is switched on and
//!    carries a url and a token wins.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

/// The folders an August build has written its data under: the Tauri app's
/// identifier first, then every name the Electron product used.
pub const APP_DIRS: [&str; 5] = [
    "com.augusttrading.desktop",
    "August Trading",
    "august-trading",
    "August Trading Harness",
    "August 3.5",
];

/// A reachable desk: where to POST and the bearer token. `source` names the
/// file (or `environment`) it came from; the token is never printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bridge {
    pub url: String,
    pub token: String,
    pub source: String,
}

/// Everything discovery reads from the process, so tests can inject it.
#[derive(Debug, Clone, Default)]
pub struct DiscoveryEnv {
    pub bridge_url: Option<String>,
    pub bridge_token: Option<String>,
    pub bridge_config: Option<PathBuf>,
    pub store_dir: Option<PathBuf>,
    pub exe_dir: Option<PathBuf>,
    pub data_roots: Vec<PathBuf>,
}

fn non_empty(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.trim().is_empty())
}

impl DiscoveryEnv {
    pub fn from_process() -> Self {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf));
        Self {
            bridge_url: non_empty("AUGUST_BRIDGE_URL"),
            bridge_token: non_empty("AUGUST_BRIDGE_TOKEN"),
            bridge_config: non_empty("AUGUST_BRIDGE_CONFIG").map(PathBuf::from),
            store_dir: non_empty("AUGUST_STORE_DIR").map(PathBuf::from),
            exe_dir,
            data_roots: platform_data_roots(),
        }
    }

    /// Every config file this environment would consider, in order.
    pub fn config_candidates(&self) -> Vec<PathBuf> {
        if let Some(explicit) = &self.bridge_config {
            return vec![explicit.clone()];
        }
        let mut out = Vec::new();
        if let Some(dir) = &self.exe_dir {
            out.push(dir.join("..").join("agent-bridge.json"));
        }
        for root in &self.data_roots {
            for app in APP_DIRS {
                out.push(root.join(app).join("agent-bridge.json"));
            }
        }
        out
    }
}

/// The per-user app-data roots: `%APPDATA%` on Windows, Application Support on
/// macOS, `$XDG_CONFIG_HOME` (or `~/.config`) elsewhere.
pub fn platform_data_roots() -> Vec<PathBuf> {
    let home = non_empty("USERPROFILE").or_else(|| non_empty("HOME")).map(PathBuf::from);
    if cfg!(windows) {
        non_empty("APPDATA")
            .map(PathBuf::from)
            .or_else(|| home.map(|h| h.join("AppData").join("Roaming")))
            .into_iter()
            .collect()
    } else if cfg!(target_os = "macos") {
        home.map(|h| h.join("Library").join("Application Support"))
            .into_iter()
            .collect()
    } else {
        non_empty("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| home.map(|h| h.join(".config")))
            .into_iter()
            .collect()
    }
}

fn modified(path: &Path) -> SystemTime {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

fn live_bridge(raw: &Value) -> Option<(String, String)> {
    if raw.get("enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let url = raw.get("url").and_then(Value::as_str).filter(|u| !u.is_empty())?;
    let token = raw.get("token").and_then(Value::as_str).filter(|t| !t.is_empty())?;
    Some((url.to_owned(), token.to_owned()))
}

/// Find the live desk, or say plainly why there is none.
pub fn find_bridge(env: &DiscoveryEnv) -> Result<Bridge, String> {
    if let (Some(url), Some(token)) = (&env.bridge_url, &env.bridge_token) {
        return Ok(Bridge { url: url.clone(), token: token.clone(), source: "environment".into() });
    }
    let candidates = env.config_candidates();
    let mut found = Vec::new();
    for file in &candidates {
        let Ok(text) = std::fs::read_to_string(file) else { continue };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else { continue };
        found.push((file.clone(), modified(file), live_bridge(&raw)));
    }
    let newest_live = found
        .iter()
        .filter_map(|(file, mtime, live)| live.as_ref().map(|l| (file, *mtime, l)))
        .max_by_key(|(_, mtime, _)| *mtime);
    if let Some((file, _, (url, token))) = newest_live {
        return Ok(Bridge { url: url.clone(), token: token.clone(), source: file.display().to_string() });
    }
    if let Some((file, _, _)) = found.first() {
        return Err(format!(
            "Agent access is off (or August is closed). Turn it on in August: Settings → Data → Agent access. Config: {}",
            file.display()
        ));
    }
    let looked: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
    Err(format!(
        "August's agent bridge was not found. Open August (desktop) and turn on Settings → Data → Agent access. Looked in: {}",
        looked.join(", ")
    ))
}

/// The store root for read-only offline reads: `AUGUST_STORE_DIR`, else the
/// most recently written `<app>/store` folder among [`APP_DIRS`].
pub fn find_store_root(env: &DiscoveryEnv) -> Option<PathBuf> {
    if let Some(dir) = &env.store_dir {
        return Some(dir.clone());
    }
    env.data_roots
        .iter()
        .flat_map(|root| APP_DIRS.iter().map(move |app| root.join(app).join("store")))
        .filter(|dir| dir.is_dir())
        .max_by_key(|dir| modified(dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, value: Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value.to_string()).unwrap();
    }

    fn live(url: &str) -> Value {
        serde_json::json!({ "enabled": true, "url": url, "token": "t".repeat(40) })
    }

    #[test]
    fn environment_wins_over_every_file() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("agent-bridge.json");
        write(&config, live("http://127.0.0.1:1/rpc"));
        let env = DiscoveryEnv {
            bridge_url: Some("http://127.0.0.1:9/rpc".into()),
            bridge_token: Some("x".into()),
            bridge_config: Some(config),
            ..Default::default()
        };
        let bridge = find_bridge(&env).unwrap();
        assert_eq!(bridge.url, "http://127.0.0.1:9/rpc");
        assert_eq!(bridge.source, "environment");
    }

    #[test]
    fn a_url_without_a_token_is_not_the_environment() {
        let env = DiscoveryEnv { bridge_url: Some("http://127.0.0.1:9/rpc".into()), ..Default::default() };
        assert!(find_bridge(&env).is_err());
    }

    #[test]
    fn an_explicit_config_is_the_only_candidate() {
        let dir = tempfile::tempdir().unwrap();
        let explicit = dir.path().join("mine.json");
        write(&explicit, live("http://127.0.0.1:2/rpc"));
        write(&dir.path().join("com.augusttrading.desktop/agent-bridge.json"), live("http://127.0.0.1:3/rpc"));
        let env = DiscoveryEnv {
            bridge_config: Some(explicit.clone()),
            data_roots: vec![dir.path().to_path_buf()],
            ..Default::default()
        };
        assert_eq!(env.config_candidates(), vec![explicit]);
        assert_eq!(find_bridge(&env).unwrap().url, "http://127.0.0.1:2/rpc");
    }

    #[test]
    fn the_tauri_app_folder_is_found() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join("com.augusttrading.desktop/agent-bridge.json"), live("http://127.0.0.1:4/rpc"));
        let env = DiscoveryEnv { data_roots: vec![dir.path().to_path_buf()], ..Default::default() };
        let bridge = find_bridge(&env).unwrap();
        assert_eq!(bridge.url, "http://127.0.0.1:4/rpc");
        assert!(bridge.source.contains("com.augusttrading.desktop"));
    }

    #[test]
    fn legacy_electron_folders_are_found_and_switched_off_ones_skipped() {
        let dir = tempfile::tempdir().unwrap();
        write(&dir.path().join("August Trading/agent-bridge.json"), serde_json::json!({ "enabled": false, "url": "http://127.0.0.1:5/rpc", "token": "t" }));
        write(&dir.path().join("August 3.5/agent-bridge.json"), live("http://127.0.0.1:6/rpc"));
        let env = DiscoveryEnv { data_roots: vec![dir.path().to_path_buf()], ..Default::default() };
        assert_eq!(find_bridge(&env).unwrap().url, "http://127.0.0.1:6/rpc");
    }

    #[test]
    fn the_newest_live_config_wins() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("august-trading/agent-bridge.json");
        let new = dir.path().join("com.augusttrading.desktop/agent-bridge.json");
        write(&old, live("http://127.0.0.1:7/rpc"));
        write(&new, live("http://127.0.0.1:8/rpc"));
        let past = SystemTime::now() - std::time::Duration::from_secs(3600);
        fs::File::options().write(true).open(&old).unwrap().set_modified(past).unwrap();
        let env = DiscoveryEnv { data_roots: vec![dir.path().to_path_buf()], ..Default::default() };
        assert_eq!(find_bridge(&env).unwrap().url, "http://127.0.0.1:8/rpc");
    }

    #[test]
    fn off_and_missing_are_told_apart() {
        let dir = tempfile::tempdir().unwrap();
        let env = DiscoveryEnv { data_roots: vec![dir.path().to_path_buf()], ..Default::default() };
        assert!(find_bridge(&env).unwrap_err().contains("was not found"));
        write(&dir.path().join("August Trading/agent-bridge.json"), serde_json::json!({ "enabled": false }));
        assert!(find_bridge(&env).unwrap_err().contains("Agent access is off"));
    }

    #[test]
    fn the_installed_copy_beside_the_exe_is_a_candidate() {
        let env = DiscoveryEnv { exe_dir: Some(PathBuf::from("/x/agent")), ..Default::default() };
        assert_eq!(env.config_candidates()[0], PathBuf::from("/x/agent/../agent-bridge.json"));
    }

    #[test]
    fn the_store_root_prefers_the_override_then_an_existing_app_store() {
        let dir = tempfile::tempdir().unwrap();
        let env = DiscoveryEnv { data_roots: vec![dir.path().to_path_buf()], ..Default::default() };
        assert_eq!(find_store_root(&env), None);
        fs::create_dir_all(dir.path().join("com.augusttrading.desktop/store")).unwrap();
        assert_eq!(find_store_root(&env), Some(dir.path().join("com.augusttrading.desktop/store")));
        let forced = DiscoveryEnv { store_dir: Some(PathBuf::from("/s")), ..env };
        assert_eq!(find_store_root(&forced), Some(PathBuf::from("/s")));
    }
}
