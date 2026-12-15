//! Start August at login, hidden in the tray, so outside agents keep the desk
//! across a reboot. Off by default; the trader turns it on in Settings → Data
//! → Agent access. On Windows it is one value under the per-user Run key
//! (`HKCU\…\Run`, no admin rights), pointing at THIS exe with `--background`.
//! A dev build refuses, so a debug exe never registers itself to run at login.

use std::path::Path;

use crate::background::BACKGROUND_FLAG;

/// The per-user Run key and the value August owns in it.
pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const RUN_VALUE: &str = "August Trading";

/// What Windows runs at login: this exe, quoted, started hidden in the tray.
pub fn login_command(exe: &Path) -> String {
    format!("\"{}\" {}", exe.display(), BACKGROUND_FLAG)
}

/// Is a stored Run value ours, for this exe? A value left by another install
/// (another path) does not count as on: the switch shows off, and turning it
/// on rewrites it to this exe.
pub fn entry_matches(stored: &str, exe: &Path) -> bool {
    stored.trim().eq_ignore_ascii_case(&login_command(exe))
}

/// Start at login exists only in a release build on Windows.
pub fn supported() -> bool {
    cfg!(windows) && !cfg!(debug_assertions)
}

#[cfg(windows)]
mod platform {
    use super::{RUN_KEY, RUN_VALUE};
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    pub fn read() -> Option<String> {
        RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(RUN_KEY)
            .ok()?
            .get_value::<String, _>(RUN_VALUE)
            .ok()
    }

    pub fn write(command: &str) -> std::io::Result<()> {
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN_KEY)?;
        key.set_value(RUN_VALUE, &command)
    }

    pub fn remove() -> std::io::Result<()> {
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(RUN_KEY, winreg::enums::KEY_SET_VALUE)?;
        match key.delete_value(RUN_VALUE) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn read() -> Option<String> {
        None
    }
    pub fn write(_command: &str) -> std::io::Result<()> {
        Err(std::io::Error::other("start at login is Windows-only"))
    }
    pub fn remove() -> std::io::Result<()> {
        Ok(())
    }
}

/// Whether August starts at login for this exe.
pub fn is_enabled(exe: &Path) -> bool {
    platform::read().is_some_and(|stored| entry_matches(&stored, exe))
}

/// Turn start at login on (for this exe) or off.
pub fn set_enabled(exe: &Path, on: bool) -> Result<(), String> {
    if !supported() {
        return Err("Start at login is available in the installed app, not a dev build".into());
    }
    let result = if on { platform::write(&login_command(exe)) } else { platform::remove() };
    result.map_err(|error| format!("could not change start at login: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn login_command_quotes_the_exe_and_starts_hidden() {
        let exe = PathBuf::from(r"C:\Program Files\August Trading\August Trading.exe");
        assert_eq!(
            login_command(&exe),
            r#""C:\Program Files\August Trading\August Trading.exe" --background"#
        );
    }

    #[test]
    fn only_this_exe_counts_as_on() {
        let exe = PathBuf::from(r"C:\Apps\August Trading.exe");
        assert!(entry_matches(r#""C:\Apps\August Trading.exe" --background"#, &exe));
        assert!(entry_matches(r#"  "c:\apps\august trading.exe" --background "#, &exe));
        assert!(!entry_matches(r#""D:\Old\August Trading.exe" --background"#, &exe));
        assert!(!entry_matches(r#""C:\Apps\August Trading.exe""#, &exe), "a visible start is not ours");
    }

    #[test]
    fn a_dev_build_never_registers_itself() {
        if cfg!(debug_assertions) {
            assert!(!supported());
            assert!(set_enabled(Path::new("x.exe"), true).is_err());
        }
    }
}
