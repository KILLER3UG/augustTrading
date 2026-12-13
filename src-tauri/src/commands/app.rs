//! `app:get-version` → `app_get_version`.

/// The running build's version, as Electron's `app.getVersion()` returned it.
#[tauri::command]
pub fn app_get_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}
