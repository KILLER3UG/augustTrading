//! Reads and replaces a settings file without losing what was in it.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub(super) fn backup_if_exists(path: &Path) -> Result<Option<PathBuf>, String> {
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

pub(super) fn safe_write_with_restore(path: &Path, content: &str, backup: Option<&Path>) -> Result<(), String> {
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

pub(super) fn read_existing_strict(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "refusing to overwrite {} because it could not be read cleanly: {e}",
            path.display()
        )),
    }
}
