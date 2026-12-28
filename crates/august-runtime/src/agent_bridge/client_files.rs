//! Finds the files an agent needs to connect, and copies them to the user data folder.

use std::path::{Path, PathBuf};

/// The signal skill for outside agents (`agentClient/skills/august-signal`), installed beside the
/// client so that Settings can show its path.
pub const SIGNAL_SKILL_FILE: &str = "skills/august-signal/SKILL.md";

/// The native client binaries (`crates/august-cli`), named for this platform.
pub fn native_client_files() -> [String; 2] {
    let suffix = std::env::consts::EXE_SUFFIX;
    [format!("august-mcp{suffix}"), format!("august-cli{suffix}")]
}

/// The native client pair a connect command runs from `dir`, when both binaries
/// are present. Returns `(mcp, cli)`.
pub fn preferred_client_paths(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let [mcp, cli] = native_client_files();
    let (native_mcp, native_cli) = (dir.join(mcp), dir.join(cli));
    (native_mcp.is_file() && native_cli.is_file()).then_some((native_mcp, native_cli))
}

/// The first directory among `candidates` that holds the NATIVE pair.
pub fn first_native_client(candidates: impl IntoIterator<Item = PathBuf>) -> Option<(PathBuf, PathBuf)> {
    let [mcp, cli] = native_client_files();
    candidates.into_iter().find_map(|dir| {
        let (m, c) = (dir.join(&mcp), dir.join(&cli));
        (m.is_file() && c.is_file()).then_some((m, c))
    })
}
