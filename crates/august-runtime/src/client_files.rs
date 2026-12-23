//! Put a new file in place, also over a program that is running.
//!
//! An agent app keeps `august-mcp` running for as long as it is open, and
//! Windows refuses to write over a running program. It does let the program be
//! renamed, so the running one steps aside and a later start deletes it.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Marks a program that stepped aside: `august-mcp.exe.old-1`.
const ASIDE: &str = ".old-";
/// More than this many still in use at once means something else is wrong.
const MAX_ASIDE: u32 = 20;

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

/// Delete the copies that stepped aside earlier. One that still runs stays.
fn sweep_aside(to: &Path) {
    let (Some(dir), Some(name)) = (to.parent(), to.file_name().and_then(|n| n.to_str())) else {
        return;
    };
    let prefix = format!("{name}{ASIDE}");
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(|n| n.starts_with(&prefix)) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn same_content(a: &Path, b: &Path) -> bool {
    let size = |p: &Path| fs::metadata(p).map(|m| m.len()).ok();
    size(b).is_some() && size(a) == size(b) && matches!((fs::read(a), fs::read(b)), (Ok(x), Ok(y)) if x == y)
}

/// Make `to` a copy of `from`. The new file is written beside `to` first, so a
/// copy that fails half way leaves the old one working.
pub fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    sweep_aside(to);
    if same_content(from, to) {
        return Ok(());
    }
    let fresh = sibling(to, ".new");
    let placed = fs::copy(from, &fresh).and_then(|_| fs::rename(&fresh, to)).or_else(|refused| {
        if !to.exists() || !same_content(from, &fresh) {
            return Err(refused);
        }
        let aside = (1..=MAX_ASIDE).map(|n| sibling(to, &format!("{ASIDE}{n}"))).find(|p| !p.exists()).ok_or(refused)?;
        fs::rename(to, &aside)?;
        fs::rename(&fresh, to).inspect_err(|_| {
            let _ = fs::rename(&aside, to);
        })
    });
    if placed.is_err() {
        let _ = fs::remove_file(&fresh);
    }
    placed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Child, Command, Stdio};

    fn names(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        out.sort();
        out
    }

    /// Not a check: the program the test below starts and updates while it runs.
    #[test]
    #[ignore = "started by a_running_program_is_replaced_and_cleared_away_later"]
    fn stay_running_until_stdin_closes() {
        println!("running");
        let _ = std::io::stdin().read(&mut [0u8; 1]);
    }

    fn start(program: &Path) -> Child {
        let mut child = Command::new(program)
            .args(["--ignored", "--exact", "--nocapture", "client_files::tests::stay_running_until_stdin_closes"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.as_mut().unwrap()).lines();
        assert!(lines.any(|l| l.unwrap().contains("running")), "the program did not start");
        child
    }

    #[test]
    fn a_running_program_is_replaced_and_cleared_away_later() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("source"), dir.path().join("tool.exe"));
        fs::copy(std::env::current_exe().unwrap(), &to).unwrap();
        fs::write(&from, "version 2").unwrap();
        let mut child = start(&to);
        assert!(fs::copy(&from, &to).is_err(), "a plain copy is what the system refuses");

        replace_file(&from, &to).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"version 2");
        assert!(child.try_wait().unwrap().is_none(), "the running program was not stopped");

        drop(child.stdin.take());
        child.wait().unwrap();
        replace_file(&from, &to).unwrap();
        assert_eq!(names(dir.path()), ["source", "tool.exe"], "nothing is left behind");
    }

    #[test]
    fn a_failed_copy_keeps_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let to = dir.path().join("tool.exe");
        fs::write(&to, "version 1").unwrap();
        assert!(replace_file(&dir.path().join("missing"), &to).is_err());
        assert_eq!(fs::read(&to).unwrap(), b"version 1");
        assert_eq!(names(dir.path()), ["tool.exe"]);
    }
}
