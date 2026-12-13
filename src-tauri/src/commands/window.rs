//! `window:set-titlebar-overlay` → `window_set_titlebar_overlay`.

use serde_json::Value;

/// Electron paints the native caption buttons over the page through
/// `titleBarOverlay`, a Chromium window feature. Tauri has no equivalent on
/// Windows (its `set_title_bar_style` is macOS-only), so the overlay request
/// cannot be applied and the answer is `false` — the same answer Electron's
/// handler gives when `setTitleBarOverlay` is not a function.
#[tauri::command]
pub fn window_set_titlebar_overlay(opts: Value) -> bool {
    let _ = opts;
    false
}
