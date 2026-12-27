//! Commands to encrypt and decrypt secrets. Any failure is `null`, and the app then falls back.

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
