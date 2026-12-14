//! `update:*` → `update_*`: the desktop auto-update, on `tauri-plugin-updater`.
//!
//! The renderer drives the same five calls the Electron updater answered
//! (check, download, install, status, quit-now) and reads the same public
//! status shape (`shared/updaterStateMachine.cjs` › `createUpdateInfo`), so the
//! Settings update control needs no change.
//!
//! TRUST. Every release artifact is signed with the release key (minisign,
//! `TAURI_SIGNING_PRIVATE_KEY` in CI) and the plugin verifies the download
//! against the public key compiled into this build (`plugins.updater.pubkey`).
//! A build with no public key REFUSES to check: an update it cannot verify is
//! never offered, never downloaded and never installed.

use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The public update status plus the update the last check found and the
/// verified bytes of the last download.
#[derive(Default)]
pub struct UpdaterState {
    info: Mutex<UpdateInfo>,
    pending: Mutex<Option<Update>>,
    downloaded: Mutex<Option<Vec<u8>>>,
}

#[derive(Clone)]
struct UpdateInfo {
    status: &'static str,
    progress: f64,
    version: Option<String>,
    error: Option<String>,
    bytes_per_second: u64,
    transferred: u64,
    total: u64,
    release_notes: Option<String>,
    last_checked_at: Option<u64>,
}

impl Default for UpdateInfo {
    fn default() -> Self {
        Self {
            status: "idle",
            progress: 0.0,
            version: None,
            error: None,
            bytes_per_second: 0,
            transferred: 0,
            total: 0,
            release_notes: None,
            last_checked_at: None,
        }
    }
}

impl UpdateInfo {
    fn to_public(&self) -> Value {
        json!({
            "status": self.status,
            "progress": self.progress,
            "version": self.version,
            "error": self.error,
            "bytesPerSecond": self.bytes_per_second,
            "transferred": self.transferred,
            "total": self.total,
            "releaseNotes": self.release_notes,
            "lastCheckedAt": self.last_checked_at,
        })
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Apply `change` to the status, publish it as `update-status`, and return it.
fn publish(app: &AppHandle, state: &UpdaterState, change: impl FnOnce(&mut UpdateInfo)) -> Value {
    let public = {
        let mut info = state.info.lock().unwrap_or_else(|e| e.into_inner());
        change(&mut info);
        info.to_public()
    };
    let _ = app.emit("update-status", &public);
    public
}

fn fail(app: &AppHandle, state: &UpdaterState, message: String) -> Value {
    publish(app, state, |info| {
        info.status = "error";
        info.error = Some(message);
    })
}

/// Whether this build carries an updater public key. Without one no download
/// can be verified, so the updater stays off.
fn has_public_key(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty())
}

/// Release notes are markdown; the Settings card shows at most 4,000 chars.
fn clip_notes(notes: Option<String>) -> Option<String> {
    notes
        .map(|n| n.chars().take(4000).collect::<String>())
        .filter(|n| !n.trim().is_empty())
}

#[tauri::command]
pub async fn update_check(app: AppHandle, state: State<'_, UpdaterState>) -> Result<Value, ()> {
    if !has_public_key(&app) {
        return Ok(fail(
            &app,
            &state,
            "Updates are off in this build: it carries no release signing key, so no download could be verified.".into(),
        ));
    }
    {
        let status = state.info.lock().unwrap_or_else(|e| e.into_inner()).status;
        if matches!(status, "checking" | "downloading" | "downloaded" | "installing") {
            return Ok(state.info.lock().unwrap_or_else(|e| e.into_inner()).to_public());
        }
    }
    publish(&app, &state, |info| {
        info.status = "checking";
        info.error = None;
    });
    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(error) => return Ok(fail(&app, &state, format!("Updater unavailable: {error}"))),
    };
    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            let notes = clip_notes(update.body.clone());
            *state.pending.lock().unwrap_or_else(|e| e.into_inner()) = Some(update);
            Ok(publish(&app, &state, |info| {
                info.status = "available";
                info.version = Some(version);
                info.release_notes = notes;
                info.error = None;
                info.last_checked_at = Some(now_ms());
            }))
        }
        Ok(None) => {
            *state.pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
            Ok(publish(&app, &state, |info| {
                info.status = "upToDate";
                info.version = None;
                info.release_notes = None;
                info.error = None;
                info.last_checked_at = Some(now_ms());
            }))
        }
        Err(error) => Ok(fail(&app, &state, format!("Update check failed: {error}"))),
    }
}

#[tauri::command]
pub async fn update_download(app: AppHandle, state: State<'_, UpdaterState>) -> Result<Value, ()> {
    let Some(update) = state.pending.lock().unwrap_or_else(|e| e.into_inner()).clone() else {
        return Ok(fail(&app, &state, "No update to download: check for updates first.".into()));
    };
    publish(&app, &state, |info| {
        info.status = "downloading";
        info.progress = 0.0;
        info.transferred = 0;
        info.total = 0;
        info.error = None;
    });
    let started = std::time::Instant::now();
    let progress_app = app.clone();
    let mut transferred: u64 = 0;
    // `download` verifies the bytes against the build's public key before it
    // returns them; an unsigned or tampered installer is an error here.
    let result = update
        .download(
            |chunk, total| {
                transferred += chunk as u64;
                let total = total.unwrap_or(0);
                let elapsed = started.elapsed().as_secs_f64().max(0.001);
                let state = progress_app.state::<UpdaterState>();
                publish(&progress_app, &state, |info| {
                    info.transferred = transferred;
                    info.total = total;
                    info.bytes_per_second = (transferred as f64 / elapsed) as u64;
                    info.progress = if total > 0 { (transferred as f64 / total as f64 * 100.0).min(100.0) } else { 0.0 };
                });
            },
            || {},
        )
        .await;
    match result {
        Ok(bytes) => {
            *state.downloaded.lock().unwrap_or_else(|e| e.into_inner()) = Some(bytes);
            Ok(publish(&app, &state, |info| {
                info.status = "downloaded";
                info.progress = 100.0;
                info.bytes_per_second = 0;
                info.error = None;
            }))
        }
        Err(error) => Ok(fail(&app, &state, format!("Download failed or could not be verified: {error}"))),
    }
}

/// Install the verified download and restart into the new version.
fn install_downloaded(app: &AppHandle, state: &UpdaterState) -> bool {
    let update = state.pending.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let bytes = state.downloaded.lock().unwrap_or_else(|e| e.into_inner()).take();
    let (Some(update), Some(bytes)) = (update, bytes) else {
        return false;
    };
    publish(app, state, |info| info.status = "installing");
    match update.install(bytes) {
        Ok(()) => {
            app.restart();
        }
        Err(error) => {
            fail(app, state, format!("Install failed: {error}"));
            false
        }
    }
}

#[tauri::command]
pub fn update_install(app: AppHandle, state: State<'_, UpdaterState>) -> bool {
    let downloaded = state.info.lock().unwrap_or_else(|e| e.into_inner()).status == "downloaded";
    downloaded && install_downloaded(&app, &state)
}

#[tauri::command]
pub fn update_get_status(state: State<'_, UpdaterState>) -> Value {
    state.info.lock().unwrap_or_else(|e| e.into_inner()).to_public()
}

/// Quit now: install a verified download if there is one, else just exit.
#[tauri::command]
pub fn update_quit_now(app: AppHandle, state: State<'_, UpdaterState>) {
    if !install_downloaded(&app, &state) {
        app.exit(0);
    }
}
