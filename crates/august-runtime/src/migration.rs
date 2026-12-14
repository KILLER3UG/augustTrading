//! One-time Electron store migration.
//!
//! The desktop app used to keep its stores as plain JSON files under Electron's
//! `userData`. The Tauri shell keeps them under its own store root, so the first
//! Tauri boot has to carry the old tree across exactly once.
//!
//! The rules:
//!  - The migration runs only when the Tauri store directory does not exist
//!    yet. A store that is already there belongs to the new shell; it is never
//!    merged into or overwritten.
//!  - Every file is copied, preserving its path relative to the Electron root,
//!    through a temp file and an atomic rename.
//!  - A `.migrated-from-electron` marker is written last, so a crash mid-copy
//!    never looks like a finished migration.
//!  - The Electron directory is read-only from here: nothing in it is moved,
//!    rewritten or deleted, so a failed migration always leaves the source
//!    intact for the next boot.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use crate::store::{error_code, rename_replace, with_suffix, StoreError};

/// Written at the root of the Tauri store once every file has been copied.
pub const MIGRATION_MARKER: &str = ".migrated-from-electron";

/// Written before the first copy. Its presence is what distinguishes OUR
/// half-finished run (safe to resume) from a store the new shell already owns
/// (never touched).
pub const MIGRATION_IN_PROGRESS: &str = ".migrating-from-electron";

/// What a migration did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationOutcome {
    /// The Tauri store already existed; nothing was read or written.
    AlreadyPresent,
    /// The Electron store was missing or held no files; nothing was written.
    SourceEmpty,
    /// `files` files were copied and the marker written.
    Migrated { files: usize },
}

/// Copy the Electron store into the Tauri store when the latter is empty.
///
/// The Electron tree is only ever read. On any failure the half-written temp
/// file is removed and the error is returned; files already copied stay
/// complete, and no marker is written, so the next boot can retry.
pub fn migrate_electron_store_if_empty(
    electron_store: &Path,
    tauri_store: &Path,
) -> Result<MigrationOutcome, StoreError> {
    if tauri_store.join(MIGRATION_MARKER).exists() {
        return Ok(MigrationOutcome::AlreadyPresent);
    }
    // A store directory without our in-progress marker belongs to the new
    // shell: it is neither merged into nor overwritten. A directory WITH the
    // marker is a crashed run of ours, resumed below.
    let resuming = tauri_store.join(MIGRATION_IN_PROGRESS).exists();
    if tauri_store.exists() && !resuming {
        return Ok(MigrationOutcome::AlreadyPresent);
    }
    if !electron_store.is_dir() {
        return Ok(MigrationOutcome::SourceEmpty);
    }

    let mut files = Vec::new();
    collect_files(electron_store, &mut files).map_err(|err| {
        StoreError::new(format!(
            "migration failed reading {}: {}",
            electron_store.display(),
            error_code(&err)
        ))
    })?;
    if files.is_empty() {
        return Ok(MigrationOutcome::SourceEmpty);
    }
    files.sort();

    fs::create_dir_all(tauri_store).map_err(|err| {
        StoreError::new(format!(
            "migration failed creating {}: {}",
            tauri_store.display(),
            error_code(&err)
        ))
    })?;
    if !resuming {
        write_atomic(&tauri_store.join(MIGRATION_IN_PROGRESS), b"electron store migration\n")
            .map_err(|err| copy_error(Path::new(MIGRATION_IN_PROGRESS), &err))?;
    }

    let mut copied = 0usize;
    for file in &files {
        let relative = file.strip_prefix(electron_store).unwrap_or(file);
        let target = tauri_store.join(relative);
        // Resume never overwrites: a file the crashed run already wrote is
        // complete (writes are atomic), and the source is read-only.
        if target.exists() {
            copied += 1;
            continue;
        }
        let bytes = fs::read(file).map_err(|err| copy_error(relative, &err))?;
        write_atomic(&target, &bytes).map_err(|err| copy_error(relative, &err))?;
        copied += 1;
    }

    let marker = format!("{{\"migratedFrom\":\"electron\",\"files\":{copied}}}\n");
    write_atomic(&tauri_store.join(MIGRATION_MARKER), marker.as_bytes()).map_err(|err| {
        StoreError::new(format!(
            "migration failed writing {MIGRATION_MARKER}: {}",
            error_code(&err)
        ))
    })?;

    Ok(MigrationOutcome::Migrated { files: copied })
}

fn copy_error(relative: &Path, err: &io::Error) -> StoreError {
    StoreError::new(format!(
        "migration failed for {}: {}",
        relative.display(),
        error_code(err)
    ))
}

/// Every regular file under `dir`, recursively. Directory entries are sorted so
/// a failure happens at a predictable file and the copy order is stable.
fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    let mut entries = fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_files(&entry.path(), out)?;
        } else if file_type.is_file() {
            out.push(entry.path());
        }
    }
    Ok(())
}

/// Write `bytes` to `<to>.tmp`, fsync, then rename over `to`. The temp file is
/// removed on any failure, so a caller never sees a half-written target.
fn write_atomic(to: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = with_suffix(to, ".tmp");
    let result = (|| -> io::Result<()> {
        let mut handle = fs::File::create(&tmp)?;
        handle.write_all(bytes)?;
        handle.sync_all()?;
        rename_replace(&tmp, to)
    })();
    match result {
        Ok(()) => Ok(()),
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_file(root: &Path, relative: &str, contents: &str) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, contents).unwrap();
    }

    #[test]
    fn missing_source_is_a_noop() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");

        let outcome = migrate_electron_store_if_empty(&electron, &tauri).unwrap();
        assert_eq!(outcome, MigrationOutcome::SourceEmpty);
        assert!(!tauri.exists());
    }

    #[test]
    fn empty_source_is_a_noop() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        fs::create_dir_all(&electron).unwrap();
        let tauri = dir.path().join("tauri");

        let outcome = migrate_electron_store_if_empty(&electron, &tauri).unwrap();
        assert_eq!(outcome, MigrationOutcome::SourceEmpty);
        assert!(!tauri.exists());
    }

    #[test]
    fn existing_destination_is_left_alone() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");
        write_file(&electron, "prefs/a.json", "electron");
        write_file(&tauri, "prefs/a.json", "tauri");

        let outcome = migrate_electron_store_if_empty(&electron, &tauri).unwrap();
        assert_eq!(outcome, MigrationOutcome::AlreadyPresent);
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/a.json")).unwrap(),
            "tauri"
        );
        // The source is not touched either.
        assert_eq!(
            fs::read_to_string(electron.join("prefs/a.json")).unwrap(),
            "electron"
        );
    }

    #[test]
    fn resumes_a_crashed_migration_without_overwriting() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");
        write_file(&electron, "prefs/a.json", "electron-a");
        write_file(&electron, "prefs/b.json", "electron-b");
        // A crashed run: the in-progress marker and one file are on disk.
        write_file(&tauri, MIGRATION_IN_PROGRESS, "electron store migration\n");
        write_file(&tauri, "prefs/a.json", "already-written");

        let outcome = migrate_electron_store_if_empty(&electron, &tauri).unwrap();
        assert_eq!(outcome, MigrationOutcome::Migrated { files: 2 });
        // The file the crashed run wrote is never overwritten...
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/a.json")).unwrap(),
            "already-written"
        );
        // ...the missing one is completed, and the marker closes the run.
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/b.json")).unwrap(),
            "electron-b"
        );
        assert!(tauri.join(MIGRATION_MARKER).exists());
        // A second run is a no-op.
        assert_eq!(
            migrate_electron_store_if_empty(&electron, &tauri).unwrap(),
            MigrationOutcome::AlreadyPresent
        );
    }

    #[test]
    fn copies_every_file_with_relative_paths_and_a_marker() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");
        write_file(&electron, "top.json", "top");
        write_file(&electron, "prefs/a.json", "a");
        write_file(&electron, "prefs/nested/b.json", "b");

        let outcome = migrate_electron_store_if_empty(&electron, &tauri).unwrap();
        assert_eq!(outcome, MigrationOutcome::Migrated { files: 3 });

        assert_eq!(fs::read_to_string(tauri.join("top.json")).unwrap(), "top");
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/a.json")).unwrap(),
            "a"
        );
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/nested/b.json")).unwrap(),
            "b"
        );

        let marker = fs::read_to_string(tauri.join(MIGRATION_MARKER)).unwrap();
        assert!(marker.contains("\"files\":3"), "{marker}");
        // No temp files survive a successful run.
        assert!(!tauri.join("prefs/a.json.tmp").exists());
        assert!(!tauri.join(MIGRATION_MARKER).with_extension("tmp").exists());
    }

    #[test]
    fn electron_source_is_intact_after_a_successful_migration() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");
        write_file(&electron, "top.json", "top");
        write_file(&electron, "prefs/a.json", "a");

        migrate_electron_store_if_empty(&electron, &tauri).unwrap();

        assert_eq!(
            fs::read_to_string(electron.join("top.json")).unwrap(),
            "top"
        );
        assert_eq!(
            fs::read_to_string(electron.join("prefs/a.json")).unwrap(),
            "a"
        );
        // No marker was planted in the source tree.
        assert!(!electron.join(MIGRATION_MARKER).exists());
    }

    /// Hold `path` so that reading it fails until the guard is dropped: an
    /// exclusive handle on Windows, no permissions on Unix.
    struct ReadBlock {
        #[cfg(windows)]
        _handle: fs::File,
        #[cfg(unix)]
        path: PathBuf,
    }

    #[cfg(windows)]
    fn block_read(path: &Path) -> ReadBlock {
        use std::os::windows::fs::OpenOptionsExt;
        let handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .unwrap();
        ReadBlock { _handle: handle }
    }

    #[cfg(unix)]
    fn block_read(path: &Path) -> ReadBlock {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
        ReadBlock {
            path: path.to_path_buf(),
        }
    }

    impl Drop for ReadBlock {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o644));
            }
        }
    }

    #[test]
    fn partial_failure_leaves_no_half_written_file() {
        let dir = tempdir().unwrap();
        let electron = dir.path().join("electron");
        let tauri = dir.path().join("tauri");
        write_file(&electron, "a.json", "first");
        write_file(&electron, "z.json", "locked");

        let block = block_read(&electron.join("z.json"));
        let err = migrate_electron_store_if_empty(&electron, &tauri).unwrap_err();
        drop(block);

        assert!(err.message().contains("z.json"), "{err}");
        // The file copied before the failure is complete ...
        assert_eq!(
            fs::read_to_string(tauri.join("a.json")).unwrap(),
            "first"
        );
        // ... the failing one is absent, with no temp debris ...
        assert!(!tauri.join("z.json").exists());
        assert!(!tauri.join("z.json.tmp").exists());
        assert!(!tauri.join("a.json.tmp").exists());
        // ... no marker claims success ...
        assert!(!tauri.join(MIGRATION_MARKER).exists());
        // ... and the source still holds both files.
        assert_eq!(
            fs::read_to_string(electron.join("a.json")).unwrap(),
            "first"
        );
        assert_eq!(
            fs::read_to_string(electron.join("z.json")).unwrap(),
            "locked"
        );
    }
}
