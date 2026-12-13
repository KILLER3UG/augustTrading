//! `crypto:*` → `crypto_*`. Electron's `safeStorage` answer is `null` on every
//! failure; `august_runtime::secrets` returns a typed error, mapped back to
//! that `null` here so the renderer's fallback is unchanged.

/// `enc:v1:<base64>` or `null` when the secret is empty / the OS refused.
#[tauri::command]
pub fn crypto_encrypt(plaintext: String) -> Option<String> {
    august_runtime::secrets::encrypt_secret(&plaintext).ok()
}

/// The plaintext or `null` when the payload is not a valid envelope.
#[tauri::command]
pub fn crypto_decrypt(payload: String) -> Option<String> {
    august_runtime::secrets::decrypt_secret(&payload).ok()
}
