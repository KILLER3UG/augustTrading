//! Saves the app's data as files.
//!
//! - A key is a path of plain names (no `..`, limited depth), so it cannot leave the store folder.
//! - A write goes to `<file>.tmp`, the old version to `<file>.bak`, then the new file gets its
//!   name. A crash leaves the old file whole.
//! - A value is at most [`MAX_VALUE_BYTES`].
//! - A missing file is a first run, not an error.
//! - Windows device names (`CON`, `NUL`, `COM1`) are refused.
//!
//! [`file_key_for`] must give the same names as `fileKeyFor` in
//! `src/services/infrastructure/storeBackend.ts`.

use std::fmt;
use std::fs;
use std::io::{self, Write as _};
use std::path::{Component, Path, PathBuf};
use std::thread;
use std::time::Duration;

/// One value's ceiling. Well past any real store and far below "the disk is
/// full because a model looped".
pub const MAX_VALUE_BYTES: usize = 32 * 1024 * 1024;
/// Segments per key: `profiles/<user>/notebook/shards/skills` is 5.
pub const MAX_DEPTH: usize = 6;

const MAX_KEY_CHARS: usize = 400;
const MAX_SEGMENT_CHARS: usize = 120;

/// A failed store operation, with the text the app shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreError {
    message: String,
}

impl StoreError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// The error text.
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for StoreError {}

/// `a/b-c/d` as `['a','b-c','d']`, or `None` when a part is not a plain name.
pub fn key_segments(key: &str) -> Option<Vec<&str>> {
    let trimmed = key.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_KEY_CHARS {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.is_empty() || parts.len() > MAX_DEPTH {
        return None;
    }
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        if part.is_empty() || part.chars().count() > MAX_SEGMENT_CHARS {
            return None;
        }
        if !part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return None;
        }
        if part == "." || part == ".." {
            return None;
        }
        if is_reserved_device_name(part) {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

/// The full path of a key, or `None` when the key is not allowed or the path would leave the store
/// folder.
pub fn path_for_key(root: &Path, key: &str) -> Option<PathBuf> {
    let parts = key_segments(key)?;
    let root_resolved = absolute(root);
    let (last, dirs) = parts.split_last()?;
    let mut abs = root_resolved.clone();
    for part in dirs {
        abs.push(part);
    }
    abs.push(format!("{last}.json"));
    if !abs.starts_with(&root_resolved) {
        return None;
    }
    Some(abs)
}

/// The file name of a key: every character outside `[A-Za-z0-9._-]` becomes `-<hex>`. It works on
/// UTF-16 units, as `fileKeyFor` in the app does, so an emoji becomes two of them.
pub fn file_key_for(key: &str) -> String {
    let mut out = String::from("prefs/");
    for unit in key.encode_utf16() {
        if unit < 128 {
            let ch = unit as u8 as char;
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                out.push(ch);
                continue;
            }
        }
        out.push('-');
        out.push_str(&format!("{unit:x}"));
    }
    out
}

/// One store rooted at a directory. Mirrors `createStore(root)`.
#[derive(Debug, Clone)]
pub struct Store {
    root: PathBuf,
}

impl Store {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The file name of a key.
    pub fn key_segments(key: &str) -> Option<Vec<&str>> {
        crate::store::key_segments(key)
    }

    /// The saved text, or `None` when there is none. A file that exists but can't be read is an
    /// error, so that nobody takes it for a first run.
    pub fn read(&self, key: &str) -> Result<Option<String>, StoreError> {
        let file = path_for_key(&self.root, key).ok_or_else(invalid_key)?;
        match fs::read(&file) {
            // Broken characters are replaced, not refused.
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(StoreError::new(format!(
                "read failed: {}",
                error_code(&err)
            ))),
        }
    }

    /// Atomically store `value`, returning the number of bytes written.
    pub fn write(&self, key: &str, value: &str) -> Result<usize, StoreError> {
        let file = path_for_key(&self.root, key).ok_or_else(invalid_key)?;
        let bytes = value.len();
        if bytes > MAX_VALUE_BYTES {
            return Err(StoreError::new(format!(
                "value is {bytes} bytes, over the {MAX_VALUE_BYTES}-byte ceiling"
            )));
        }
        let tmp = with_suffix(&file, ".tmp");
        let result = (|| -> io::Result<()> {
            if let Some(parent) = file.parent() {
                fs::create_dir_all(parent)?;
            }
            {
                let mut handle = fs::File::create(&tmp)?;
                handle.write_all(value.as_bytes())?;
                handle.sync_all()?;
            }
            // Keep the old version first. If that fails, the new one is still written, and the
            // failure is reported.
            match fs::copy(&file, with_suffix(&file, ".bak")) {
                Ok(_) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => eprintln!(
                    "[storeFs] could not keep a backup for {}: {}",
                    file.display(),
                    error_code(&err)
                ),
            }
            rename_replace(&tmp, &file)
        })();
        match result {
            Ok(()) => Ok(bytes),
            Err(err) => {
                let _ = fs::remove_file(&tmp);
                Err(StoreError::new(format!(
                    "write failed: {}",
                    error_code(&err)
                )))
            }
        }
    }

    /// Delete a key; a missing one is fine. The `.bak` goes too, or the next write could treat it
    /// as the last version.
    pub fn remove(&self, key: &str) -> Result<(), StoreError> {
        let file = path_for_key(&self.root, key).ok_or_else(invalid_key)?;
        match fs::remove_file(&file) {
            Ok(()) => {
                let _ = fs::remove_file(with_suffix(&file, ".bak"));
                Ok(())
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let _ = fs::remove_file(with_suffix(&file, ".bak"));
                Ok(())
            }
            Err(err) => Err(StoreError::new(format!(
                "remove failed: {}",
                error_code(&err)
            ))),
        }
    }

    /// Every key that starts with `prefix`, read back from the file names. A folder that can't be
    /// read counts as empty.
    pub fn list(&self, prefix: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut parts = Vec::new();
        walk(&self.location(), prefix, &mut parts, &mut out);
        out
    }

    /// Where this store lives, for the Settings card and for support.
    pub fn location(&self) -> PathBuf {
        absolute(&self.root)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

fn invalid_key() -> StoreError {
    StoreError::new("invalid store key")
}

fn walk(dir: &Path, prefix: &str, parts: &mut Vec<String>, out: &mut Vec<String>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        parts.push(name.clone());
        if is_dir {
            walk(&entry.path(), prefix, parts, out);
            parts.pop();
            continue;
        }
        if let Some(stem) = name.strip_suffix(".json") {
            let mut key = parts[..parts.len() - 1].join("/");
            if !key.is_empty() {
                key.push('/');
            }
            key.push_str(stem);
            if prefix.is_empty() || key.starts_with(prefix) {
                out.push(key);
            }
        }
        parts.pop();
    }
}

/// Waits between tries of a rename that Windows blocked. The live file is not deleted before all of
/// them have failed.
const RENAME_BACKOFF_MS: [u64; 3] = [10, 25, 50];

/// Rename over an existing file. An antivirus or backup program can block it for a moment, so it
/// tries again a few times. Only then does it delete the old file and rename.
pub(crate) fn rename_replace(from: &Path, to: &Path) -> io::Result<()> {
    let mut last = match fs::rename(from, to) {
        Ok(()) => return Ok(()),
        Err(err) if is_transient_lock(&err) => err,
        Err(err) => return Err(err),
    };
    for delay in RENAME_BACKOFF_MS {
        thread::sleep(Duration::from_millis(delay));
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if is_transient_lock(&err) => last = err,
            Err(err) => return Err(err),
        }
    }
    match fs::remove_file(to) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        // The target could not be cleared either; report the rename refusal,
        // which names the real problem.
        Err(_) => return Err(last),
    }
    fs::rename(from, to)
}

fn is_transient_lock(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(5) | Some(32) | Some(33))
}

/// The short code of a common error (Node's `err.code`), else `unknown`.
pub(crate) fn error_code(err: &io::Error) -> String {
    match err.kind() {
        io::ErrorKind::NotFound => "ENOENT".into(),
        io::ErrorKind::PermissionDenied => "EACCES".into(),
        io::ErrorKind::AlreadyExists => "EEXIST".into(),
        _ => match err.raw_os_error() {
            Some(32) | Some(33) => "EBUSY".into(),
            Some(5) => "EACCES".into(),
            _ => "unknown".into(),
        },
    }
}

pub(crate) fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Whether Windows treats this name as a device. `CON.txt` is still `CON`.
fn is_reserved_device_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    let name = stem.trim_end_matches([' ', '.']).to_ascii_uppercase();
    if matches!(name.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return true;
    }
    let bytes = name.as_bytes();
    bytes.len() == 4
        && matches!(&bytes[..3], b"COM" | b"LPT")
        && matches!(bytes[3], b'1'..=b'9')
}

/// The absolute path without `.` and `..`, without reading the disk.
fn absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => path.to_path_buf(),
        }
    };
    normalize(&joined)
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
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

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempdir().unwrap();
        let store = Store::new(dir.path());
        (dir, store)
    }

    #[test]
    fn write_read_remove_roundtrip() {
        let (_dir, store) = store();
        assert_eq!(store.write("profiles/ada/notebook", "hello").unwrap(), 5);
        assert_eq!(
            store.read("profiles/ada/notebook").unwrap().as_deref(),
            Some("hello")
        );
        store.remove("profiles/ada/notebook").unwrap();
        assert_eq!(store.read("profiles/ada/notebook").unwrap(), None);
        // Removing an absent key is already the desired state.
        store.remove("profiles/ada/notebook").unwrap();
    }

    #[test]
    fn read_missing_is_a_first_run() {
        let (_dir, store) = store();
        assert_eq!(store.read("never/written").unwrap(), None);
    }

    #[test]
    fn atomic_replace_keeps_previous_as_backup_and_leaves_no_temp() {
        let (_dir, store) = store();
        store.write("profiles/ada/notebook", "first").unwrap();
        store.write("profiles/ada/notebook", "second").unwrap();

        assert_eq!(
            store.read("profiles/ada/notebook").unwrap().as_deref(),
            Some("second")
        );
        let file = path_for_key(&store.root, "profiles/ada/notebook").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "second");
        assert_eq!(
            fs::read_to_string(with_suffix(&file, ".bak")).unwrap(),
            "first"
        );
        assert!(!with_suffix(&file, ".tmp").exists());
    }

    #[test]
    fn remove_clears_the_backup_too() {
        let (_dir, store) = store();
        store.write("profiles/ada/notebook", "first").unwrap();
        store.write("profiles/ada/notebook", "second").unwrap();
        let file = path_for_key(&store.root, "profiles/ada/notebook").unwrap();
        assert!(with_suffix(&file, ".bak").exists());

        store.remove("profiles/ada/notebook").unwrap();
        assert!(!file.exists());
        assert!(!with_suffix(&file, ".bak").exists());
    }

    #[test]
    fn remove_clears_a_stale_backup_when_the_file_is_gone() {
        let (_dir, store) = store();
        store.write("k", "first").unwrap();
        store.write("k", "second").unwrap();
        let file = path_for_key(&store.root, "k").unwrap();
        fs::remove_file(&file).unwrap();
        assert!(with_suffix(&file, ".bak").exists());

        store.remove("k").unwrap();
        assert!(!with_suffix(&file, ".bak").exists());
    }

    #[test]
    fn file_key_escaping_matches_store_backend() {
        assert_eq!(
            file_key_for("provider_configs_v1"),
            "prefs/provider_configs_v1"
        );
        assert_eq!(file_key_for("a/b c:d"), "prefs/a-2fb-20c-3ad");
        // Astral characters are two UTF-16 code units, hence two escapes.
        assert_eq!(file_key_for("emoji-\u{1F600}"), "prefs/emoji--d83d-de00");
    }

    #[test]
    fn reserved_device_names_are_refused() {
        for key in ["CON", "nul", "Com1", "LPT9", "aux.txt", "a/PRN/b", "com1.json"] {
            assert_eq!(key_segments(key), None, "{key}");
            assert_eq!(path_for_key(Path::new("root"), key), None, "{key}");
        }
        assert!(key_segments("console").is_some());
        assert!(key_segments("COM0").is_some());
        assert!(key_segments("COM10").is_some());
    }

    #[test]
    fn traversal_and_odd_keys_are_refused() {
        for key in [
            "",
            "   ",
            ".",
            "..",
            "a/../b",
            "a/./b",
            "/etc/passwd",
            "a//b",
            "a\\b",
            "a/ b",
            "a/..",
            "../x",
        ] {
            assert_eq!(key_segments(key), None, "{key:?}");
        }
        assert_eq!(
            key_segments("a/b-c/d_e.f"),
            Some(vec!["a", "b-c", "d_e.f"])
        );
        assert!(key_segments("a/b/c/d/e/f").is_some());
        assert_eq!(key_segments("a/b/c/d/e/f/g"), None);
        let long = "x".repeat(MAX_SEGMENT_CHARS + 1);
        assert_eq!(key_segments(&long), None);
    }

    #[test]
    fn path_for_key_stays_under_root() {
        let root = Path::new("store-root");
        assert_eq!(
            path_for_key(root, "a/b"),
            Some(absolute(root).join("a").join("b.json"))
        );
        assert_eq!(
            path_for_key(root, "top"),
            Some(absolute(root).join("top.json"))
        );
    }

    #[test]
    fn invalid_keys_report_the_js_error_string() {
        let (_dir, store) = store();
        assert_eq!(
            store.read("..").unwrap_err().message(),
            "invalid store key"
        );
        assert_eq!(
            store.write("CON", "x").unwrap_err().message(),
            "invalid store key"
        );
        assert_eq!(
            store.remove("a//b").unwrap_err().message(),
            "invalid store key"
        );
    }

    #[test]
    fn values_over_the_ceiling_are_refused() {
        let (_dir, store) = store();
        let value = "x".repeat(MAX_VALUE_BYTES + 1);
        let err = store.write("big", &value).unwrap_err();
        assert_eq!(
            err.message(),
            format!(
                "value is {} bytes, over the {MAX_VALUE_BYTES}-byte ceiling",
                MAX_VALUE_BYTES + 1
            )
        );
        assert!(!path_for_key(&store.root, "big").unwrap().exists());
    }

    #[test]
    fn list_walks_json_files_and_filters_by_prefix() {
        let (_dir, store) = store();
        store.write("a/one", "1").unwrap();
        store.write("a/two", "2").unwrap();
        store.write("b/three", "3").unwrap();
        // The backup is not a key.
        store.write("a/one", "1b").unwrap();

        let mut all = store.list("");
        all.sort();
        assert_eq!(all, vec!["a/one", "a/two", "b/three"]);

        let mut a = store.list("a/");
        a.sort();
        assert_eq!(a, vec!["a/one", "a/two"]);

        assert_eq!(store.list("missing"), Vec::<String>::new());
    }

    #[test]
    fn location_is_absolute() {
        let (_dir, store) = store();
        assert!(store.location().is_absolute());
    }
}
