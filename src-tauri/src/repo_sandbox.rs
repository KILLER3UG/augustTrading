//! The ONE path rule for the repo bridge: may this repo-relative path be
//! touched? Ported from `shared/repoSandbox.cjs` (the Electron rule), and
//! stricter where Windows needs it.
//!
//! The model may read and edit August's own source only inside the active
//! checkout (`AUGUSTTRADING_REPO` in dev, the self-hosted clone in the
//! installed app). Every `repo_list` / `repo_read` / `repo_write` path goes
//! through [`resolve_repo_path`], so the commands never hand-roll a
//! containment check that a `..`, a drive letter or a link slips past.
//!
//! Denied on purpose:
//! - dependency and build trees (writing them is not editing the app), the
//!   git database and checkpoint storage;
//! - environment files;
//! - the build manifest (`package.json` carries npm lifecycle hooks, the
//!   lockfile decides what `npm install` fetches, `.npmrc` can redirect the
//!   registry): an editable manifest turns "edit the source" into "run a
//!   command", a privilege the product never promised;
//! - toolchain configuration the build EXECUTES or that steers resolution
//!   (`*.config.{js,ts,…}`, `tsconfig*.json`): `vite build` runs
//!   `vite.config.ts` as code;
//! - binary assets (the bridge carries UTF-8 text, so a write would corrupt
//!   them).
//!
//! Windows additions over the Node rule: a segment with `:` (an alternate
//! data stream or a drive), a trailing dot or space (Win32 strips them, so
//! `package.json.` IS `package.json`), a control character, or a reserved
//! device name (`NUL`, `CON`, `COM1`, …) is refused outright, and segment
//! names are matched case-insensitively.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const DENY_SEGMENTS: &[&str] = &["node_modules", ".git", "dist", "dist_electron", ".august-checkpoints", "target"];
const DENIED_BUILD_FILES: &[&str] = &["package.json", "package-lock.json", ".npmrc"];
const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "woff", "woff2", "ttf", "otf", "eot", "pdf", "zip", "gz", "exe",
    "dll", "node", "wasm", "mp4", "mov", "mp3", "wav",
];
const DEVICE_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2",
    "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9", "conin$", "conout$",
];

/// A path the sandbox allows: where it is on disk, and how to name it back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoPath {
    pub abs: PathBuf,
    /// Forward-slash, repo-relative, as written (after normalisation).
    pub rel: String,
}

/// `{rel}` as written by the model → the file it names, or why it is refused.
pub fn resolve_repo_path(root: &Path, rel: &str) -> Result<RepoPath, String> {
    let cleaned = rel.replace('\\', "/");
    if cleaned.trim().is_empty() {
        return Err("path is required".into());
    }
    if cleaned.starts_with('/') || has_drive_prefix(&cleaned) {
        return Err("path must be relative to the repo".into());
    }

    // Lexical containment: `..` may not climb out, and the root itself is not
    // a file anyone edits.
    let mut parts: Vec<&str> = Vec::new();
    for segment in cleaned.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err("path must stay inside the repo".into());
                }
            }
            name => {
                if let Some(reason) = windows_unsafe_segment(name) {
                    return Err(reason);
                }
                parts.push(name);
            }
        }
    }
    if parts.is_empty() {
        return Err("path must stay inside the repo".into());
    }
    let root_abs = lexical_absolute(root);
    let abs = parts.iter().fold(root_abs.clone(), |acc, part| acc.join(part));

    // Resolved containment: a link (or a Windows junction) INSIDE the repo
    // that points outside it is invisible to the lexical check, so the target
    // is resolved too. Fail CLOSED when the root itself does not resolve: a
    // dangling link or a raced delete is exactly the case that becomes a way
    // out.
    let real_root = fs::canonicalize(&root_abs).map_err(|_| "the repo root does not resolve on disk".to_owned())?;
    let real = realpath_with_tail(&abs).map_err(|error| format!("path could not be resolved: {error}"))?;
    let real_rel = match real.strip_prefix(&real_root) {
        Ok(inside) if !inside.as_os_str().is_empty() => inside.to_path_buf(),
        _ => return Err("path must stay inside the repo".into()),
    };
    let real_parts: Vec<String> = real_rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    // The deny list is matched on BOTH the path as written and the path as
    // it resolves: a linked `node_modules` is invisible to the first, and a
    // link named `notes.txt` that lands on a config file to the second.
    let all_segments = parts.iter().map(|p| p.to_string()).chain(real_parts.iter().cloned());
    for segment in all_segments {
        let lower = segment.to_ascii_lowercase();
        if DENY_SEGMENTS.contains(&lower.as_str()) {
            return Err(format!("\"{segment}\" is not editable"));
        }
    }
    let base = parts.last().map(|p| p.to_string()).unwrap_or_default();
    let real_base = real_parts.last().cloned().unwrap_or_default();
    for candidate in [base, real_base] {
        if let Some(reason) = denied_file_name(&candidate) {
            return Err(reason.into());
        }
    }
    Ok(RepoPath { abs, rel: parts.join("/") })
}

/// Why a file NAME (the last segment) may not be touched, if it may not.
fn denied_file_name(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with(".env") {
        return Some("environment files are not editable");
    }
    if DENIED_BUILD_FILES.contains(&lower.as_str()) {
        return Some("the build manifest is not editable");
    }
    if is_toolchain_config(&lower) {
        return Some("build toolchain configuration is not editable");
    }
    if let Some((_, ext)) = lower.rsplit_once('.') {
        if BINARY_EXTENSIONS.contains(&ext) {
            return Some("binary files are not editable");
        }
    }
    None
}

/// `*.config.{js,jsx,ts,tsx,cjs,mjs,cts,mts,…}` or `tsconfig*.json`
/// (the Node rule's `/([^/]*\.config\.[cm]?[jt]sx?|tsconfig[^/]*\.json)$/i`).
fn is_toolchain_config(lower: &str) -> bool {
    if lower.starts_with("tsconfig") && lower.ends_with(".json") {
        return true;
    }
    let Some(index) = lower.rfind(".config.") else {
        return false;
    };
    let ext = &lower[index + ".config.".len()..];
    let ext = ext.strip_prefix(['c', 'm']).unwrap_or(ext);
    matches!(ext, "js" | "jsx" | "ts" | "tsx")
}

fn has_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// A segment Windows would read as something other than its plain name.
fn windows_unsafe_segment(name: &str) -> Option<String> {
    if name.contains(':') {
        return Some("a path segment may not contain ':'".into());
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("a path segment may not end with a dot or a space".into());
    }
    if name.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
        return Some("a path segment may not contain control or wildcard characters".into());
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end().to_ascii_lowercase();
    if DEVICE_NAMES.contains(&stem.as_str()) {
        return Some(format!("\"{name}\" is a reserved device name"));
    }
    None
}

/// `path.resolve` without touching the filesystem.
fn lexical_absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map(|cwd| cwd.join(path)).unwrap_or_else(|_| path.to_path_buf())
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The real path of `abs` with its links resolved, for the deepest part of it
/// that exists yet; the rest is kept as written (a file about to be written is
/// normal). Errors other than "not there yet" fail the call.
fn realpath_with_tail(abs: &Path) -> io::Result<PathBuf> {
    let mut current = abs.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(real) => {
                return Ok(tail.iter().rev().fold(real, |acc, part| acc.join(part)));
            }
            Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
                let Some(name) = current.file_name().map(|n| n.to_os_string()) else {
                    return Err(error);
                };
                tail.push(name);
                if !current.pop() {
                    return Err(error);
                }
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("august-sandbox-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src").join("app.ts"), "x").unwrap();
        dir
    }

    fn denied(root: &Path, rel: &str) -> String {
        match resolve_repo_path(root, rel) {
            Ok(ok) => panic!("{rel:?} was allowed as {ok:?}"),
            Err(error) => error,
        }
    }

    #[test]
    fn ordinary_source_paths_are_allowed_and_normalised() {
        let root = scratch("ok");
        let existing = resolve_repo_path(&root, "src/app.ts").unwrap();
        assert_eq!(existing.rel, "src/app.ts");
        assert_eq!(existing.abs, lexical_absolute(&root).join("src").join("app.ts"));
        assert_eq!(resolve_repo_path(&root, "src\\app.ts").unwrap().rel, "src/app.ts");
        assert_eq!(resolve_repo_path(&root, "./src/new/dir/file.ts").unwrap().rel, "src/new/dir/file.ts");
        assert_eq!(resolve_repo_path(&root, "src/x/../app.ts").unwrap().rel, "src/app.ts");
        assert_eq!(resolve_repo_path(&root, "docs/README.md").unwrap().rel, "docs/README.md");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn paths_that_leave_the_repo_are_refused() {
        let root = scratch("escape");
        for rel in ["", "  ", ".", "./", "..", "../x.ts", "src/../../x.ts", "/etc/passwd", "\\windows\\win.ini", "C:/x.ts", "c:x.ts", "//server/share/x"] {
            let error = denied(&root, rel);
            assert!(error.contains("inside the repo") || error.contains("relative") || error.contains("required"), "{rel:?}: {error}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dependency_build_git_and_checkpoint_trees_are_refused_in_any_case() {
        let root = scratch("deny");
        for rel in ["node_modules/x/index.js", "Node_Modules/x.js", ".git/config", "dist/index.html", "DIST/x.js", "dist_electron/a", ".august-checkpoints/1/src/app.ts", "src/node_modules/a.ts", "target/release/x.rs"] {
            assert!(denied(&root, rel).contains("is not editable"), "{rel:?}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn env_manifest_toolchain_and_binary_files_are_refused() {
        let root = scratch("files");
        let cases = [
            (".env", "environment"),
            ("src/.env.local", "environment"),
            (".ENV", "environment"),
            ("package.json", "manifest"),
            ("Package-Lock.json", "manifest"),
            (".npmrc", "manifest"),
            ("vite.config.ts", "toolchain"),
            ("eslint.config.js", "toolchain"),
            ("vitest.config.mts", "toolchain"),
            ("postcss.config.cjs", "toolchain"),
            ("tsconfig.json", "toolchain"),
            ("tsconfig.node.json", "toolchain"),
            ("tsconfig.scripts.json", "toolchain"),
            ("capacitor.config.ts", "toolchain"),
            ("public/favicon.ico", "binary"),
            ("public/logo.PNG", "binary"),
            ("fonts/a.woff2", "binary"),
            ("bin/tool.exe", "binary"),
        ];
        for (rel, kind) in cases {
            assert!(denied(&root, rel).contains(kind), "{rel:?} should be refused as {kind}");
        }
        // Near misses stay editable.
        for rel in ["src/config.ts", "src/app.config.json", "docs/tsconfig-notes.md", "src/environment.ts", "src/packages.json.ts"] {
            assert!(resolve_repo_path(&root, rel).is_ok(), "{rel:?} should be allowed");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_aliases_of_a_denied_name_are_refused() {
        let root = scratch("win");
        for rel in ["package.json.", "package.json ", "src/app.ts:stream", "src/app.ts::$DATA", "NUL", "src/con.ts", "src/COM1.txt", "src/a?.ts", "src/a\u{0}.ts"] {
            denied(&root, rel);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_root_that_does_not_resolve_fails_closed() {
        let root = std::env::temp_dir().join(format!("august-sandbox-missing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert!(denied(&root, "src/app.ts").contains("does not resolve"));
    }

    /// A directory link inside the repo that points outside it: the lexical
    /// path looks contained, the resolved one is not. Windows uses a junction
    /// (no privilege needed); a host that cannot make one skips the case.
    #[test]
    fn a_link_inside_the_repo_that_points_outside_is_refused() {
        let root = scratch("link");
        let outside = std::env::temp_dir().join(format!("august-sandbox-outside-{}", std::process::id()));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.ts"), "s").unwrap();
        let link = root.join("src").join("escape");
        if !make_dir_link(&outside, &link) {
            eprintln!("skipping: this host cannot create a directory link");
            return;
        }
        assert!(denied(&root, "src/escape/secret.ts").contains("inside the repo"));
        assert!(denied(&root, "src/escape/new-file.ts").contains("inside the repo"));
        // A link that stays inside but lands in a denied tree is refused too.
        fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
        let inner = root.join("src").join("deps");
        if make_dir_link(&root.join("node_modules"), &inner) {
            assert!(denied(&root, "src/deps/pkg/index.js").contains("is not editable"));
        }
        remove_dir_link(&link);
        remove_dir_link(&inner);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[cfg(windows)]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false)
    }

    #[cfg(not(windows))]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    /// Remove the LINK only: a recursive delete through a junction would
    /// empty the folder it points at.
    fn remove_dir_link(link: &Path) {
        #[cfg(windows)]
        let _ = fs::remove_dir(link);
        #[cfg(not(windows))]
        let _ = fs::remove_file(link);
    }
}
