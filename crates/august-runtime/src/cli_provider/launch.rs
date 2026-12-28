//! Finds the program to start.

use std::path::{Component, Path, PathBuf};

use super::CliBackend;

/// What to start. Always the program itself, never a shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCliLaunch {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

/// The script an npm `.cmd` file starts, so that `node.exe` can run it without `cmd.exe`. Refuses
/// absolute paths, network paths, `..`, and links that leave `shim_dir`.
pub fn parse_npm_cmd_shim_script(shim_dir: &Path, shim_text: &str) -> Option<PathBuf> {
    let root = shim_dir.canonicalize().ok()?;
    let mut quoted = shim_text.lines().flat_map(quoted_texts);
    quoted.find_map(|text| {
        let candidate = shim_dir.join(script_in_shim_dir(text)?);
        // The link target must be inside the folder too.
        let target = candidate.canonicalize().ok()?;
        (candidate.is_file() && target.starts_with(&root)).then_some(target)
    })
}

/// The texts between double quotes. One without a closing quote is left out.
fn quoted_texts(line: &str) -> Vec<&str> {
    let pieces: Vec<&str> = line.split('"').collect();
    pieces[1..].chunks_exact(2).map(|pair| pair[0]).collect()
}

/// The relative script path in a quoted text such as `%dp0%\node_modules\x\cli.js`.
fn script_in_shim_dir(quoted: &str) -> Option<PathBuf> {
    let path = quoted.strip_prefix("%dp0%\\").or_else(|| quoted.strip_prefix("%~dp0\\"))?;
    let is_script = [".js", ".mjs", ".cjs"].iter().any(|ending| path.ends_with(ending));
    if !is_script || path.starts_with(['\\', '/']) || path.contains(':') {
        return None;
    }
    // Shims use backslashes, which only Windows reads as separators.
    let path: PathBuf = path.split(['\\', '/']).collect();
    path.components().all(|part| matches!(part, Component::Normal(_))).then_some(path)
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let folders = std::env::var_os("PATH")?;
    std::env::split_paths(&folders).map(|folder| folder.join(name)).find(|path| path.is_file())
}

/// Finds the program on PATH. On Windows an npm install has only a `.cmd` file, which is read for
/// the script it starts.
pub fn resolve_cli_launch(backend: CliBackend) -> Option<ResolvedCliLaunch> {
    let direct = |program| ResolvedCliLaunch { program, prefix_args: Vec::new() };
    if !cfg!(windows) {
        return find_in_path(backend.id()).map(direct);
    }
    if let Some(program) = find_in_path(&format!("{}.exe", backend.id())) {
        return Some(direct(program));
    }
    let shim = find_in_path(&format!("{}.cmd", backend.id()))?;
    let folder = shim.parent()?;
    let script = parse_npm_cmd_shim_script(folder, &std::fs::read_to_string(&shim).ok()?)?;
    let own_node = Some(folder.join("node.exe")).filter(|path| path.is_file());
    Some(ResolvedCliLaunch {
        program: own_node.or_else(|| find_in_path("node.exe"))?,
        prefix_args: vec![script.to_string_lossy().into_owned()],
    })
}
