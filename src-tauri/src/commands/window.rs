//! `window:set-titlebar-overlay` → `window_set_titlebar_overlay`.

use serde_json::Value;

/// Always `false`: Tauri cannot color the window buttons on Windows (`set_title_bar_style` is for
/// macOS only).
#[tauri::command]
pub fn window_set_titlebar_overlay(opts: Value) -> bool {
    let _ = opts;
    false
}
