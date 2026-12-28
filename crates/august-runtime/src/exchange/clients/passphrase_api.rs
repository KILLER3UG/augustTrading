//! The signed request that Bitget and OKX share. Both sign time, method, path and body, and both
//! want a passphrase with the key.

use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
use serde_json::Value;

use super::super::hmac::sign_base64;
use super::super::vault::{now_ms, DecryptedCredentials};
use super::super::ExchangeMode;
use super::common::{base_url_for, text, verify_allowed_url};

/// Where the two exchanges differ.
pub(super) struct PassphraseApi {
    /// For error messages.
    pub name: &'static str,
    /// The `code` of an accepted request.
    pub ok_code: &'static str,
    pub key_header: &'static str,
    pub sign_header: &'static str,
    pub timestamp_header: &'static str,
    pub passphrase_header: &'static str,
    /// Set to 1 on a demo connection. Without it, the order would be a real one.
    pub demo_header: &'static str,
    pub format_timestamp: fn(u64) -> String,
}

impl PassphraseApi {
    pub fn headers(
        &self,
        creds: &DecryptedCredentials,
        method: &str,
        path_and_query: &str,
        body: &str,
        ts_ms: u64,
    ) -> Result<HeaderMap, String> {
        let ts = (self.format_timestamp)(ts_ms);
        let sig = sign_base64(&creds.api_secret, &format!("{ts}{method}{path_and_query}{body}"));
        let pass = creds
            .passphrase
            .as_deref()
            .ok_or_else(|| format!("{} requires an API passphrase", self.name))?;
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        for (header, value, problem) in [
            (self.key_header, creds.api_key.as_str(), "invalid API key characters"),
            (self.sign_header, &sig, "invalid signature header"),
            (self.timestamp_header, &ts, "invalid timestamp header"),
            (self.passphrase_header, pass, "invalid passphrase characters"),
        ] {
            headers.insert(header, HeaderValue::from_str(value).map_err(|_| problem)?);
        }
        if matches!(creds.mode, ExchangeMode::Demo) {
            headers.insert(self.demo_header, HeaderValue::from_static("1"));
        }
        Ok(headers)
    }

    /// The `data` of the answer. Any other code than `ok_code` is an error.
    pub async fn request(
        &self,
        client: &reqwest::Client,
        creds: &DecryptedCredentials,
        method: &str,
        path_and_query: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let name = self.name;
        let url = format!("{}{}", base_url_for(creds.venue, creds.mode), path_and_query);
        verify_allowed_url(&url)?;
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let headers = self.headers(creds, method, path_and_query, &body, now_ms())?;
        let req = match method {
            "GET" => client.get(&url).headers(headers),
            "POST" => client.post(&url).headers(headers).body(body),
            _ => return Err(format!("unsupported {name} method {method}")),
        };
        let resp = req
            .send()
            .await
            .map_err(|e| format!("{name} network error: {}", e.without_url()))?;
        let status = resp.status();
        let answer = resp
            .text()
            .await
            .map_err(|e| format!("{name} response read failed: {}", e.without_url()))?;
        let json: Value = serde_json::from_str(&answer)
            .map_err(|_| format!("{name} returned non-JSON (HTTP {status})"))?;
        let code = text(&json, "code");
        if !status.is_success() || code != self.ok_code {
            let msg = json
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("request rejected");
            return Err(format!("{name} error ({code}): {msg}"));
        }
        Ok(json.get("data").cloned().unwrap_or(Value::Null))
    }
}
