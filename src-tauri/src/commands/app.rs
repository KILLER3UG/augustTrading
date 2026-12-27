//! `app:get-version` → `app_get_version`.

/// The version of the running build.
#[tauri::command]
pub fn app_get_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}
