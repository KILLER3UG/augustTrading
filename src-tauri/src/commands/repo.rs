//! `repo:*` → `repo_*`. Ported from the `setupRepoBridge` handlers in
//! `electron/main.cjs`.
//!
//! SCOPE: `repo_info` is a real port (it reports the same shape from the same
//! environment). The file operations are NOT ported to Rust yet: they return
//! Electron's own unavailable object when `AUGUSTTRADING_REPO` is unset, and a
//! clear "not wired" object when it is set. The sandbox that guards those
//! paths (`shared/repoSandbox.cjs`) is security-critical, and a half-ported
//! containment check would be worse than none.

use std::env;
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

fn clone_url_configured() -> bool {
    env::var("AUGUSTTRADING_CLONE_URL")
        .map(|url| !url.trim().is_empty())
        .unwrap_or(false)
}

/// `path.resolve` without touching the filesystem.
fn absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => path.to_path_buf(),
        }
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

fn repo_root() -> Option<PathBuf> {
    env::var("AUGUSTTRADING_REPO")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(|value| absolute(Path::new(&value)))
}

/// Main.cjs's object for a call that arrives with no active checkout.
fn no_checkout() -> Value {
    json!({
        "ok": false,
        "error": "no checkout is active: in dev set AUGUSTTRADING_REPO; in the installed app run repo_setup once (owner sets AUGUSTTRADING_CLONE_URL)",
    })
}

/// The checkout exists, but the operation itself is not ported.
fn not_wired() -> Value {
    json!({
        "ok": false,
        "error": "the repo bridge is not wired in the Tauri shell yet",
    })
}

fn unavailable() -> Value {
    match repo_root() {
        None => no_checkout(),
        Some(_) => not_wired(),
    }
}

/// `{ok:true, available, mode, reason?, cloneUrlConfigured}` or the dev-mode
/// equivalent with the checkout root.
#[tauri::command]
pub fn repo_info() -> Value {
    match repo_root() {
        None => {
            let reason = if tauri::is_dev() {
                "AUGUSTTRADING_REPO is not set"
            } else {
                "no self-hosted checkout yet — run repo_setup once (AUGUSTTRADING_CLONE_URL must be set)"
            };
            json!({
                "ok": true,
                "available": false,
                "mode": "bundled",
                "reason": reason,
                "cloneUrlConfigured": clone_url_configured(),
            })
        }
        Some(root) => {
            let serving = if root.join("dist").join("index.html").exists() {
                "checkout"
            } else {
                "bundled"
            };
            json!({
                "ok": true,
                "available": true,
                "root": root.display().to_string(),
                "mode": if tauri::is_dev() { "dev" } else { "self-hosted" },
                "serving": serving,
            })
        }
    }
}

#[tauri::command]
pub fn repo_list(rel: Option<String>) -> Value {
    let _ = rel;
    unavailable()
}

#[tauri::command]
pub fn repo_read(rel: String) -> Value {
    let _ = rel;
    unavailable()
}

#[tauri::command]
pub fn repo_write(rel: String, content: String) -> Value {
    let _ = (rel, content);
    unavailable()
}

#[tauri::command]
pub fn repo_apply() -> Value {
    unavailable()
}

#[tauri::command]
pub fn repo_setup() -> Value {
    if tauri::is_dev() {
        return json!({
            "ok": false,
            "error": "repo_setup is for the installed app; in dev point AUGUSTTRADING_REPO at your checkout",
        });
    }
    if !clone_url_configured() {
        return json!({
            "ok": false,
            "error": "AUGUSTTRADING_CLONE_URL is not set on this machine — the owner must name the repository to clone",
        });
    }
    not_wired()
}
