//! Keep the desk answering outside agents with its window closed.
//!
//! While Agent access is on, closing the main window hides it to a tray icon
//! instead of quitting, so the loopback bridge (`august_runtime::agent_bridge`)
//! and the renderer that answers it stay alive. `--background` starts the app
//! with the window hidden and the tray shown. The decisions are pure functions
//! here; `lib.rs` wires them to the window, the tray and the command line.

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

/// The command-line flag that starts the app hidden in the tray.
pub const BACKGROUND_FLAG: &str = "--background";

const TRAY_ID: &str = "main";
const MENU_OPEN: &str = "tray-open";
const MENU_QUIT: &str = "tray-quit";

/// How this process was launched: read once at startup and managed as state.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Launch {
    /// `--background` was passed and this is not the release smoke.
    pub background: bool,
    /// `AUGUST_SMOKE_TEST=1`: the packaged-app smoke drives this process.
    pub smoke: bool,
}

impl Launch {
    /// The smoke must see a window, so it never starts in background mode,
    /// whatever its command line says.
    pub fn from_args<I, S>(args: I, smoke: bool) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let flag = args.into_iter().any(|arg| arg.as_ref() == BACKGROUND_FLAG);
        Self {
            background: flag && !smoke,
            smoke,
        }
    }

    /// This process's own command line and environment.
    pub fn current() -> Self {
        let smoke = std::env::var("AUGUST_SMOKE_TEST").ok().as_deref() == Some("1");
        Self::from_args(std::env::args().skip(1), smoke)
    }
}

/// What a close of the main window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Hide the window to the tray; the bridge keeps answering.
    Hide,
    /// Close the window and quit, as the app always has.
    Quit,
}

/// The close decision. Agent access on keeps the desk resident; a
/// `--background` launch asked to be resident, so it stays resident too. The
/// smoke always quits.
pub fn close_action(agent_access: bool, launch: Launch) -> CloseAction {
    if launch.smoke {
        return CloseAction::Quit;
    }
    if agent_access || launch.background {
        CloseAction::Hide
    } else {
        CloseAction::Quit
    }
}

/// Bring the main window back from the tray.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Show the tray icon, creating it on first use. "Open August" (or a left
/// click on the icon) brings the window back; "Quit" exits through the normal
/// `RunEvent::Exit` path, which stops the bridge and the MCP children.
pub fn ensure_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, MENU_OPEN, "Open August", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("August Trading — agents can still reach the desk")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => show_main_window(app),
            MENU_QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAIN: Launch = Launch {
        background: false,
        smoke: false,
    };
    const BACKGROUND: Launch = Launch {
        background: true,
        smoke: false,
    };

    #[test]
    fn agent_access_off_without_the_flag_quits_as_before() {
        assert_eq!(close_action(false, PLAIN), CloseAction::Quit);
    }

    #[test]
    fn agent_access_on_hides_to_the_tray() {
        assert_eq!(close_action(true, PLAIN), CloseAction::Hide);
    }

    #[test]
    fn a_background_launch_stays_resident_either_way() {
        assert_eq!(close_action(false, BACKGROUND), CloseAction::Hide);
        assert_eq!(close_action(true, BACKGROUND), CloseAction::Hide);
    }

    #[test]
    fn the_smoke_always_quits() {
        let smoke = Launch::from_args(["--background"], true);
        assert_eq!(close_action(true, smoke), CloseAction::Quit);
        assert_eq!(close_action(false, smoke), CloseAction::Quit);
    }

    #[test]
    fn the_flag_starts_hidden_only_outside_the_smoke() {
        assert!(Launch::from_args(["--background"], false).background);
        assert!(!Launch::from_args(["--background"], true).background);
        assert!(!Launch::from_args(["--foreground", "x"], false).background);
        assert!(!Launch::from_args(Vec::<String>::new(), false).background);
    }
}
