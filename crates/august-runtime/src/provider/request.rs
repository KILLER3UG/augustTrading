//! Builds the chat request for a provider.

use super::request_formats::{anthropic_body, chat_completions_body, gemini_body, responses_body, Wire};
use super::*;

pub(super) fn insert_header(headers: &mut HeaderMap, name: &str, value: impl AsRef<str>) {
    let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
        return;
    };
    let Ok(value) = HeaderValue::from_str(value.as_ref()) else {
        return;
    };
    headers.insert(name, value);
}

pub(super) fn header_text(headers: &HeaderMap, name: &HeaderName) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

/// Validate + normalize a configured provider base URL.
pub fn normalize_provider_url(url: &str) -> Result<String, ProviderError> {
    policy::normalize_provider_url(url).map_err(ProviderError::Config)
}

pub(super) fn is_google_gemini_base_url(base_url: &str) -> bool {
    base_url.to_lowercase().contains("generativelanguage")
}

/// `encodeURIComponent`: unreserved characters plus the JS extras stay literal.
pub(super) fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Whether to stream: the app asked for it, it is not a JSON-only call, and the format can.
pub fn stream_requested(request: &ProviderRequest) -> bool {
    request.stream
        && !request.json_mode
        && request.json_schema.is_none()
        && matches!(
            request.config.api_format.as_str(),
            "chat_completions" | "messages" | "responses" | "google"
        )
}

/// Shape the provider wire request for the configured format.
pub fn provider_request_details(request: &ProviderRequest) -> Result<RequestDetails, ProviderError> {
    let config = &request.config;
    let format = config.api_format.as_str();
    let base_url = normalize_provider_url(&config.base_url)?;
    let model = config.selected_model.trim().to_string();
    if model.is_empty() {
        return Err(ProviderError::Config(
            "Choose a model before sending a provider request.".to_string(),
        ));
    }

    let mut headers = HeaderMap::new();
    insert_header(&mut headers, "content-type", "application/json");
    let api_key = config.api_key.trim().to_string();
    let stream = stream_requested(request);
    let mut body = Map::new();
    let wire = Wire { request, base_url: &base_url, model: &model, api_key: &api_key, stream };

    let url = match format {
        "chat_completions" | "openai" => chat_completions_body(&wire, &mut headers, &mut body),
        "messages" => anthropic_body(&wire, &mut headers, &mut body),
        "responses" => responses_body(&wire, &mut headers, &mut body),
        "google" => gemini_body(&wire, &mut headers, &mut body),
        _ => {
            return Err(ProviderError::Config(
                "Unknown provider API format.".to_string(),
            ));
        }
    };

    // Add the app's extra fields for the thinking effort, if there are any.
    if let Some(patch) = &request.reasoning_patch {
        for (key, value) in patch {
            body.insert(key.clone(), value.clone());
        }
    }

    // Stream opt-in AFTER the patch so a patch key cannot overwrite it.
    if stream {
        if format != "google" {
            body.insert("stream".to_string(), Value::Bool(true));
        }
        if format == "chat_completions" || format == "openai" {
            body.insert("stream_options".to_string(), json!({ "include_usage": true }));
        }
    }

    Ok(RequestDetails {
        url,
        headers,
        body: Value::Object(body),
    })
}
