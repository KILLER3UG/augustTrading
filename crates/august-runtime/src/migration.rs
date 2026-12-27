//! Copies the store of an old Electron version of August, once, on the first start.
//!
//! - It runs only when this app has no store yet. An existing store is never merged or overwritten.
//! - Each file is copied through a temporary file and a rename.
//! - `.migrated-from-electron` is written last, so an unfinished copy never looks finished.
//! - The old folder is only read, so a failed copy can start again.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use crate::store::{error_code, rename_replace, with_suffix, StoreError};

/// Written at the root of the Tauri store once every file has been copied.
pub const MIGRATION_MARKER: &str = ".migrated-from-electron";

/// Written before the first file. It tells an unfinished copy, which may go on, from a store that
/// is in use, which is never touched.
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

/// Copy the old store into the new one when that is empty. On a failure the finished files stay and
/// no marker is written, so the next start tries again.
pub fn migrate_electron_store_if_empty(
    electron_store: &Path,
    tauri_store: &Path,
) -> Result<MigrationOutcome, StoreError> {
    if tauri_store.join(MIGRATION_MARKER).exists() {
        return Ok(MigrationOutcome::AlreadyPresent);
    }
    // A folder without our marker is a store in use: leave it. With the marker it is an unfinished
    // copy: go on with it.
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
        // Never overwrite. A file that is there is complete, because it got its name last.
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

/// The `%APPDATA%` folders older versions used, newest first.
pub const ELECTRON_PRODUCT_FOLDERS: [&str; 3] = ["August Trading", "August Trading Harness", "August 3.5"];

/// Which Electron folder decided the boot migration, and what it did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ElectronMigration {
    pub folder: &'static str,
    pub outcome: MigrationOutcome,
}

/// Find the old store beside the Tauri data folder (`roaming`) and copy the first one that has
/// files.
///
/// Only `store/` is read, because Tauri cannot open the browser data beside it. A folder without
/// files is skipped. `Ok(None)` means that none had any.
pub fn migrate_electron_user_data(
    roaming: &Path,
    tauri_store: &Path,
) -> Result<Option<ElectronMigration>, (&'static str, StoreError)> {
    for folder in ELECTRON_PRODUCT_FOLDERS {
        let electron_store = roaming.join(folder).join("store");
        if !electron_store.is_dir() {
            continue;
        }
        match migrate_electron_store_if_empty(&electron_store, tauri_store) {
            Ok(MigrationOutcome::SourceEmpty) => continue,
            Ok(outcome) => return Ok(Some(ElectronMigration { folder, outcome })),
            Err(error) => return Err((folder, error)),
        }
    }
    Ok(None)
}

fn copy_error(relative: &Path, err: &io::Error) -> StoreError {
    StoreError::new(format!(
        "migration failed for {}: {}",
        relative.display(),
        error_code(err)
    ))
}

/// Every file under `dir`, sorted, so that the order is always the same.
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

/// Write to `<to>.tmp` and rename it over `to`. The temporary file is removed on a failure.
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

    /// `%APPDATA%` after Electron 1.9.0: the data under "August Trading" (store files and browser
    /// data), and the old folder with only a marker in it.
    fn electron_1_9_0_roaming(root: &Path) -> PathBuf {
        let roaming = root.join("Roaming");
        let user_data = roaming.join("August Trading");
        write_file(&user_data, "store/prefs/user_profile_v1_Ace-20Trader.json", "{\"username\":\"Ace Trader\"}");
        write_file(&user_data, "store/prefs/trade_chat_sessions_v1_Ace-20Trader.json", "[]");
        write_file(&user_data, "store/images/conv-chart/msg-user.json", "{\"images\":[\"data:image/png;base64,AA\"]}");
        write_file(&user_data, "Local Storage/leveldb/000003.log", "chromium");
        write_file(&user_data, "Preferences", "{}");
        write_file(&roaming.join("August Trading Harness"), ".migrated-to-august-trading", "2026-11-01");
        roaming
    }

    fn tauri_store(roaming: &Path) -> PathBuf {
        roaming.join("com.augusttrading.desktop").join("store")
    }

    #[test]
    fn moves_an_electron_1_9_0_store_into_an_empty_tauri_store() {
        let dir = tempdir().unwrap();
        let roaming = electron_1_9_0_roaming(dir.path());
        let tauri = tauri_store(&roaming);

        let result = migrate_electron_user_data(&roaming, &tauri).unwrap();
        assert_eq!(
            result,
            Some(ElectronMigration {
                folder: "August Trading",
                outcome: MigrationOutcome::Migrated { files: 3 },
            })
        );
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/user_profile_v1_Ace-20Trader.json")).unwrap(),
            "{\"username\":\"Ace Trader\"}"
        );
        assert!(tauri.join("prefs/trade_chat_sessions_v1_Ace-20Trader.json").is_file());
        assert!(tauri.join("images/conv-chart/msg-user.json").is_file());
        // Only the store moves: the Chromium profile is not the Tauri webview's.
        assert!(!tauri.join("Local Storage").exists());
        assert!(!tauri.join("Preferences").exists());
        // The Electron install is left exactly as it was.
        assert!(roaming.join("August Trading/store/prefs/user_profile_v1_Ace-20Trader.json").is_file());
        assert!(roaming.join("August Trading/Local Storage/leveldb/000003.log").is_file());
    }

    #[test]
    fn never_overwrites_a_tauri_store_that_already_holds_data() {
        let dir = tempdir().unwrap();
        let roaming = electron_1_9_0_roaming(dir.path());
        let tauri = tauri_store(&roaming);
        write_file(&tauri, "prefs/user_profile_v1_Ace-20Trader.json", "tauri-owned");

        let result = migrate_electron_user_data(&roaming, &tauri).unwrap();
        assert_eq!(
            result,
            Some(ElectronMigration {
                folder: "August Trading",
                outcome: MigrationOutcome::AlreadyPresent,
            })
        );
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/user_profile_v1_Ace-20Trader.json")).unwrap(),
            "tauri-owned"
        );
        assert!(!tauri.join("images").exists(), "Electron files were merged in");
        assert!(!tauri.join(MIGRATION_MARKER).exists());
    }

    #[test]
    fn a_second_boot_moves_nothing() {
        let dir = tempdir().unwrap();
        let roaming = electron_1_9_0_roaming(dir.path());
        let tauri = tauri_store(&roaming);

        migrate_electron_user_data(&roaming, &tauri).unwrap();
        // The trader works in Tauri; the old Electron files change underneath.
        write_file(&tauri, "prefs/user_profile_v1_Ace-20Trader.json", "edited in tauri");
        write_file(&roaming.join("August Trading"), "store/prefs/late.json", "late");

        let second = migrate_electron_user_data(&roaming, &tauri).unwrap();
        assert_eq!(second.map(|m| m.outcome), Some(MigrationOutcome::AlreadyPresent));
        assert_eq!(
            fs::read_to_string(tauri.join("prefs/user_profile_v1_Ace-20Trader.json")).unwrap(),
            "edited in tauri"
        );
        assert!(!tauri.join("prefs/late.json").exists());
    }

    #[test]
    fn falls_back_to_an_older_product_folder_when_the_newest_store_is_empty() {
        let dir = tempdir().unwrap();
        let roaming = dir.path().join("Roaming");
        fs::create_dir_all(roaming.join("August Trading/store")).unwrap();
        write_file(&roaming.join("August Trading Harness"), "store/prefs/a.json", "harness");
        let tauri = tauri_store(&roaming);

        let result = migrate_electron_user_data(&roaming, &tauri).unwrap();
        assert_eq!(
            result,
            Some(ElectronMigration {
                folder: "August Trading Harness",
                outcome: MigrationOutcome::Migrated { files: 1 },
            })
        );
        assert_eq!(fs::read_to_string(tauri.join("prefs/a.json")).unwrap(), "harness");
    }

    #[test]
    fn a_machine_without_electron_is_left_alone() {
        let dir = tempdir().unwrap();
        let roaming = dir.path().join("Roaming");
        fs::create_dir_all(&roaming).unwrap();
        let tauri = tauri_store(&roaming);

        assert_eq!(migrate_electron_user_data(&roaming, &tauri).unwrap(), None);
        assert!(!tauri.exists());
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
