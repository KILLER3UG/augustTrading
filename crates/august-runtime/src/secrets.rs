//! OS-backed secret encryption.
//!
//! Port of the `crypto:encrypt` / `crypto:decrypt` handlers in
//! `electron/main.cjs` (Electron `safeStorage`) and the `encryptSecret` /
//! `decryptSecret` bridge consumed by
//! `src/services/infrastructure/ProviderConfigService.ts`.
//!
//! Envelopes are `enc:v1:<base64>`: the prefix lets callers tell an encrypted
//! value from legacy plaintext and fall back gracefully. On Windows the
//! ciphertext is DPAPI (`CryptProtectData` / `CryptUnprotectData`), the same
//! OS facility Electron's `safeStorage` uses there.
//!
//! The JavaScript bridge returns `null` on every failure; here each failure is
//! a typed [`SecretsError`]. Callers that want the JS fallback behaviour treat
//! any `Err` like that `null` (store/read the plaintext instead). This module
//! never panics and never encrypts an empty secret.

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;
use thiserror::Error;

/// Prefix that marks an encrypted secret, matching the renderer's `enc:v1:`.
pub const ENCRYPTED_PREFIX: &str = "enc:v1:";

/// Why a secret could not be encrypted or decrypted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum SecretsError {
    /// The OS secret store is not available on this platform.
    #[error("OS secret encryption is unavailable on this platform")]
    Unavailable,
    /// Empty secrets are never encrypted (the JS bridge returns `null`).
    #[error("empty secrets are never encrypted")]
    EmptyPlaintext,
    /// The payload does not carry the `enc:v1:` prefix.
    #[error("secret payload is not an enc:v1 envelope")]
    NotEncrypted,
    /// The payload after the prefix is not valid base64.
    #[error("secret payload is not valid base64")]
    InvalidBase64,
    /// The OS refused to encrypt the secret.
    #[error("OS secret encryption failed")]
    EncryptionFailed,
    /// The OS refused to decrypt the payload (wrong user, corrupted, rotated).
    #[error("OS secret decryption failed")]
    DecryptionFailed,
    /// The decrypted bytes are not valid UTF-8.
    #[error("decrypted secret is not valid UTF-8")]
    InvalidUtf8,
}

/// Whether `value` is an encrypted envelope (`enc:v1:` prefix).
pub fn is_encrypted(value: &str) -> bool {
    value.starts_with(ENCRYPTED_PREFIX)
}

/// Encrypt `plaintext` into an `enc:v1:<base64>` envelope.
///
/// Mirrors `crypto:encrypt`: an empty secret is refused, and an OS failure is
/// returned as an error instead of panicking.
pub fn encrypt_secret(plaintext: &str) -> Result<String, SecretsError> {
    if plaintext.is_empty() {
        return Err(SecretsError::EmptyPlaintext);
    }
    let ciphertext = platform::protect(plaintext.as_bytes())?;
    Ok(format!("{ENCRYPTED_PREFIX}{}", STANDARD.encode(ciphertext)))
}

/// Decrypt an `enc:v1:<base64>` envelope back to its plaintext.
///
/// Mirrors `crypto:decrypt`: a value without the prefix, a malformed payload
/// and an OS decryption failure are all errors.
pub fn decrypt_secret(payload: &str) -> Result<String, SecretsError> {
    let encoded = payload
        .strip_prefix(ENCRYPTED_PREFIX)
        .ok_or(SecretsError::NotEncrypted)?;
    let ciphertext = decode_base64(encoded)?;
    let plaintext = platform::unprotect(&ciphertext)?;
    String::from_utf8(plaintext).map_err(|_| SecretsError::InvalidUtf8)
}

/// Node's `Buffer.from(x, 'base64')` tolerates missing padding and surrounding
/// whitespace; accept the same shapes before giving up.
fn decode_base64(encoded: &str) -> Result<Vec<u8>, SecretsError> {
    let trimmed = encoded.trim();
    STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .map_err(|_| SecretsError::InvalidBase64)
}

#[cfg(windows)]
mod platform {
    use super::SecretsError;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB,
    };

    fn blob(data: &[u8]) -> Option<CRYPT_INTEGER_BLOB> {
        let len = u32::try_from(data.len()).ok()?;
        Some(CRYPT_INTEGER_BLOB {
            cbData: len,
            pbData: data.as_ptr() as *mut u8,
        })
    }

    /// Copy a DPAPI output blob into owned memory and release the OS buffer.
    unsafe fn take_output(output: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        if output.pbData.is_null() {
            return Vec::new();
        }
        let bytes =
            std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut core::ffi::c_void);
        bytes
    }

    pub(super) fn protect(data: &[u8]) -> Result<Vec<u8>, SecretsError> {
        let input = blob(data).ok_or(SecretsError::EncryptionFailed)?;
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(SecretsError::EncryptionFailed);
        }
        Ok(unsafe { take_output(output) })
    }

    pub(super) fn unprotect(data: &[u8]) -> Result<Vec<u8>, SecretsError> {
        if data.is_empty() {
            return Err(SecretsError::DecryptionFailed);
        }
        let input = blob(data).ok_or(SecretsError::DecryptionFailed)?;
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(SecretsError::DecryptionFailed);
        }
        Ok(unsafe { take_output(output) })
    }
}

#[cfg(not(windows))]
mod platform {
    use super::SecretsError;

    pub(super) fn protect(_data: &[u8]) -> Result<Vec<u8>, SecretsError> {
        Err(SecretsError::Unavailable)
    }

    pub(super) fn unprotect(_data: &[u8]) -> Result<Vec<u8>, SecretsError> {
        Err(SecretsError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_encrypted_checks_the_prefix() {
        assert!(is_encrypted("enc:v1:abc"));
        assert!(!is_encrypted("sk-plaintext"));
        assert!(!is_encrypted(""));
    }

    #[test]
    fn rejects_empty_plaintext() {
        assert_eq!(encrypt_secret(""), Err(SecretsError::EmptyPlaintext));
    }

    #[test]
    fn rejects_payload_without_envelope() {
        assert_eq!(decrypt_secret("sk-plaintext"), Err(SecretsError::NotEncrypted));
    }

    #[test]
    fn rejects_invalid_base64() {
        assert_eq!(
            decrypt_secret("enc:v1:not base64!!!"),
            Err(SecretsError::InvalidBase64)
        );
    }

    #[test]
    fn corrupted_payload_returns_error() {
        // Valid base64, garbage ciphertext: the OS must refuse to decrypt it.
        let corrupted = format!(
            "{ENCRYPTED_PREFIX}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        );
        assert!(decrypt_secret(&corrupted).is_err());
    }

    #[test]
    fn truncated_payload_returns_error() {
        let corrupted = format!("{ENCRYPTED_PREFIX}{}", STANDARD.encode(b"not a dpapi blob"));
        assert!(decrypt_secret(&corrupted).is_err());
    }

    #[test]
    fn empty_envelope_returns_error() {
        assert!(decrypt_secret(ENCRYPTED_PREFIX).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn round_trips_a_secret() {
        let secret = "sk-test-1234-秘密";
        let envelope = encrypt_secret(secret).expect("encrypt");
        assert!(is_encrypted(&envelope));
        assert_eq!(decrypt_secret(&envelope).expect("decrypt"), secret);
    }

    #[cfg(windows)]
    #[test]
    fn each_encryption_is_fresh() {
        let first = encrypt_secret("same secret").expect("encrypt");
        let second = encrypt_secret("same secret").expect("encrypt");
        assert_ne!(first, second);
        assert_eq!(decrypt_secret(&first).expect("decrypt"), "same secret");
        assert_eq!(decrypt_secret(&second).expect("decrypt"), "same secret");
    }
}
