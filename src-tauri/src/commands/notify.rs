//! `notify:show` → `notify_show`: a Windows notification for an alert.
//!
//! WebView2's own web notifications need a permission prompt and carry the
//! browser's name, so the shell posts a real one. Clicking it while August
//! runs brings the window back, from the tray too.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, State};

/// Set while a standing alert or background task runs: closing the window then hides August to
/// the tray (`background::close_action`).
#[derive(Default)]
pub struct KeepRunning(pub AtomicBool);

#[tauri::command]
pub fn set_keep_running(state: State<'_, KeepRunning>, on: bool) {
    state.0.store(on, Ordering::Relaxed);
}

/// Whether the trader is looking at August. An error reads as "no", so an
/// unknown state never swallows a Windows notification.
#[tauri::command]
pub fn window_in_front(app: AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true) && w.is_focused().unwrap_or(false)
    })
}

/// The app id Windows files the notifications under. A dev build uses its own,
/// so it never borrows the installed app's settings.
#[cfg(windows)]
fn app_user_model_id(identifier: &str) -> String {
    if cfg!(debug_assertions) {
        format!("{identifier}.dev")
    } else {
        identifier.to_owned()
    }
}

/// Windows drops a notification whose app id it does not know. The installer's
/// Start-menu shortcut registers ours, but the trader may have deleted it, so
/// the id is written here too (per user, no admin rights). The uninstaller
/// removes it (`build/installer-hooks.nsh`).
#[cfg(windows)]
fn register(app_id: &str, name: &str) -> std::io::Result<()> {
    let (key, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .create_subkey(format!(r"Software\Classes\AppUserModelId\{app_id}"))?;
    key.set_value("DisplayName", &name)
}

#[cfg(windows)]
fn post(app_id: &str, name: &str, title: &str, body: &str, silent: bool, on_click: impl Fn() + Send + 'static) -> Result<(), String> {
    use tauri_winrt_notification::{Sound, Toast};
    register(app_id, name).map_err(|e| format!("could not register for notifications: {e}"))?;
    Toast::new(app_id)
        .title(title)
        .text1(body)
        .sound(if silent { None } else { Some(Sound::Reminder) })
        .on_activated(move |_| {
            on_click();
            Ok(())
        })
        .show()
        .map_err(|e| format!("Windows refused the notification: {e}"))
}

/// Post one notification. `Ok(false)` where the platform has none.
#[tauri::command]
pub async fn notify_show(app: AppHandle, title: String, body: String, silent: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let app_id = app_user_model_id(&app.config().identifier);
        let name = app.package_info().name.clone();
        tauri::async_runtime::spawn_blocking(move || {
            post(&app_id, &name, &title, &body, silent, move || crate::background::show_main_window(&app)).map(|()| true)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body, silent);
        Ok(false)
    }
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn a_dev_build_never_posts_as_the_installed_app() {
        assert_eq!(super::app_user_model_id("com.x"), "com.x.dev");
    }

    /// Shows a real banner with a sound: `cargo test --lib notify -- --ignored`.
    #[test]
    #[ignore = "posts a real Windows notification"]
    fn windows_takes_a_real_notification() {
        let id = super::app_user_model_id("com.augusttrading.desktop");
        super::post(&id, "August Trading", "August alert test", "This is how August tells you about a setup.", false, || {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(8));
    }
}
