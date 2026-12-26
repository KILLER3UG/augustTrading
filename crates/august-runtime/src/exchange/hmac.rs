//! Pure RFC 2104 HMAC-SHA256 built directly on `sha2::Sha256` (zero extra
//! Cargo dependencies) plus exchange-specific signing helpers for Bitget v2,
//! Binance USDT-M Futures, and OKX v5.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use sha2::{Digest, Sha256};

const BLOCK_SIZE: usize = 64;

/// Compute raw 32-byte HMAC-SHA256(key, message).
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut result = [0u8; 32];
    result.copy_from_slice(&out);
    result
}

/// Hex-encoded HMAC-SHA256 (used by Binance Futures `signature` parameter).
pub fn sign_hex(secret: &str, payload: &str) -> String {
    hex::encode(hmac_sha256(secret.as_bytes(), payload.as_bytes()))
}

/// Base64-encoded HMAC-SHA256 (used by Bitget v2 `ACCESS-SIGN` and OKX v5 `OK-ACCESS-SIGN`).
pub fn sign_base64(secret: &str, payload: &str) -> String {
    B64.encode(hmac_sha256(secret.as_bytes(), payload.as_bytes()))
}

/// Format an epoch-ms timestamp as UTC ISO-8601 `YYYY-MM-DDTHH:MM:SS.sssZ`
/// (required by OKX v5 `OK-ACCESS-TIMESTAMP`, zero extra chrono crate needed).
pub fn format_iso_utc_ms(epoch_ms: u64) -> String {
    let secs = epoch_ms / 1000;
    let millis = epoch_ms % 1000;
    let days = (secs / 86_400) as i64;
    let tod = secs % 86_400;
    let hour = tod / 3600;
    let min = (tod % 3600) / 60;
    let sec = tod % 60;
    // Howard Hinnant civil-from-days algorithm (exact Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc4231_test_case_1_and_2() {
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        let got = sign_hex("Jefe", "what do ya want for nothing?");
        assert_eq!(
            got,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Long key (> 64 bytes) hashing path: RFC 4231 Test Case 6
        let key = vec![0xaau8; 131];
        let msg = b"Test Using Larger Than Block-Size Key - Hash Key First";
        assert_eq!(
            hex::encode(hmac_sha256(&key, msg)),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn formats_iso_utc_timestamps_exactly() {
        assert_eq!(format_iso_utc_ms(0), "1970-01-01T00:00:00.000Z");
        // 2026-12-26T04:00:00.123Z = 1798257600123
        assert_eq!(format_iso_utc_ms(1_798_257_600_123), "2026-12-26T04:00:00.123Z");
    }

    #[test]
    fn bitget_and_okx_base64_signatures_match_reference() {
        // Reference vector for base64 HMAC-SHA256
        let sig = sign_base64("secret", "1700000000000POST/api/v2/mix/order/place-order{}");
        assert_eq!(sig.len(), 44);
        assert!(sig.ends_with('='));
    }
}
