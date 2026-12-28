//! The address, headers and body of a chat request in each of the four API formats. Every function returns the address.

use super::js_values::{js_string, js_truthy};
use super::request::{encode_uri_component, insert_header};
use super::*;

/// What every format needs. The texts are trimmed.
pub(super) struct Wire<'a> {
    pub(super) request: &'a ProviderRequest,
    pub(super) base_url: &'a str,
    pub(super) model: &'a str,
    pub(super) api_key: &'a str,
    pub(super) stream: bool,
}

/// OpenAI chat completions, which most providers accept.
pub(super) fn chat_completions_body(wire: &Wire, headers: &mut HeaderMap, body: &mut Map<String, Value>) -> String {
    let Wire { request, base_url, model, api_key, .. } = *wire;
    let config = &request.config;
    let messages = &request.messages;
    let url = format!("{base_url}/chat/completions");
    if !api_key.is_empty() && api_key != "not-needed" {
        insert_header(headers, "authorization", format!("Bearer {api_key}"));
    }
    body.insert("model".to_string(), json!(model));
    body.insert("messages".to_string(), Value::Array(messages.clone()));
    body.insert(
        "max_tokens".to_string(),
        json!(request.max_tokens.unwrap_or(4096)),
    );
    body.insert(
        "temperature".to_string(),
        json!(request.temperature.unwrap_or(0.7)),
    );
    policy::request_reasoning_side_channel(
        &config.base_url,
        &config.selected_model,
        request.reasoning_effort.as_deref().unwrap_or(""),
        body,
    );
    let schema_applied = match &request.json_schema {
        Some(schema) if js_truthy(&schema.schema) => {
            body.insert(
                "response_format".to_string(),
                json!({
                    "type": "json_schema",
                    "json_schema": {
                        "name": schema.name.clone().unwrap_or_else(|| "august_json".to_string()),
                        "strict": false,
                        "schema": schema.schema,
                    },
                }),
            );
            true
        }
        _ => false,
    };
    if !schema_applied && request.json_mode {
        body.insert(
            "response_format".to_string(),
            json!({ "type": "json_object" }),
        );
    }
    if let Some(tools) = &request.tools {
        if !tools.is_empty() {
            body.insert("tools".to_string(), Value::Array(tools.clone()));
            // Send the choice as it is: a text ("auto", "none", a tool's name) or `{ type:
            // "function", function: { name } }`. An empty text means not set.
            let choice = request
                .tool_choice
                .clone()
                .filter(|choice| !choice.as_str().map(str::is_empty).unwrap_or(false))
                .unwrap_or_else(|| serde_json::Value::String("auto".to_string()));
            body.insert("tool_choice".to_string(), choice);
        }
    }
    policy::drop_unsupported_claude_params(body);
    url
}

/// Anthropic messages.
pub(super) fn anthropic_body(wire: &Wire, headers: &mut HeaderMap, body: &mut Map<String, Value>) -> String {
    let Wire { request, base_url, model, api_key, .. } = *wire;
    let config = &request.config;
    let messages = &request.messages;
    let url = format!("{base_url}/messages");
    if !api_key.is_empty() {
        insert_header(headers, "x-api-key", &api_key);
    }
    insert_header(headers, "anthropic-version", ANTHROPIC_API_VERSION);
    insert_header(
        headers,
        "anthropic-dangerous-direct-browser-access",
        "true",
    );
    // EVERY system row, in order, joined once with two newlines.
    let system_text = messages
        .iter()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
        .map(|message| content_to_text(message.get("content").unwrap_or(&Value::Null)))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    body.insert("model".to_string(), json!(model));
    body.insert(
        "max_tokens".to_string(),
        json!(request.max_tokens.unwrap_or(4096)),
    );
    let tool_continuation = anthropic_messages::insert_conversation(
        body,
        messages,
        request.tools.as_deref().unwrap_or_default(),
        request.tool_choice.as_ref(),
        policy::can_force_tool_call(
            Some(&model),
            config.name.as_deref(),
            config.thinking_capable,
        ),
    );
    if !system_text.is_empty() {
        if let Some(system) = policy::anthropic_cached_system(&system_text) {
            body.insert("system".to_string(), system);
        }
    }
    policy::apply_anthropic_cache_policy(body);
    let thinking = policy::anthropic_thinking_fields(&AnthropicThinkingInput {
        model_id: Some(&model),
        display_name: config.name.as_deref(),
        capability_override: config.thinking_capable,
        max_tokens: request.max_tokens,
        temperature: request.temperature,
        json_mode: request.json_mode,
        reasoning_effort: request.reasoning_effort.as_deref(),
        tool_continuation,
    });
    if let Some(temperature) = thinking.temperature {
        body.insert("temperature".to_string(), json!(temperature));
    }
    if let Some(thinking) = thinking.thinking {
        body.insert("thinking".to_string(), thinking);
    }
    if let Some(output_config) = thinking.output_config {
        body.insert("output_config".to_string(), output_config);
    }
    url
}

/// OpenAI responses.
pub(super) fn responses_body(wire: &Wire, headers: &mut HeaderMap, body: &mut Map<String, Value>) -> String {
    let Wire { request, base_url, model, api_key, .. } = *wire;
    let messages = &request.messages;
    let url = format!("{base_url}/responses");
    if !api_key.is_empty() {
        insert_header(headers, "authorization", format!("Bearer {api_key}"));
    }
    let system_text = messages
        .iter()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("system"))
        .map(|message| content_to_text(message.get("content").unwrap_or(&Value::Null)))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let input = messages
        .iter()
        .filter(|message| message.get("role").and_then(Value::as_str) != Some("system"))
        .map(|message| {
            let content = message.get("content").unwrap_or(&Value::Null);
            let shaped = match content {
                Value::String(text) => Value::String(text.clone()),
                Value::Array(parts) => Value::Array(
                    parts
                        .iter()
                        .map(|part| {
                            if part.get("type").and_then(Value::as_str) == Some("text") {
                                json!({
                                    "type": "input_text",
                                    "text": part.get("text").cloned().unwrap_or(Value::Null),
                                })
                            } else {
                                json!({
                                    "type": "input_image",
                                    "image_url": part
                                        .get("image_url")
                                        .and_then(|image| image.get("url"))
                                        .cloned()
                                        .unwrap_or(Value::Null),
                                })
                            }
                        })
                        .collect(),
                ),
                other => other.clone(),
            };
            json!({
                "role": message.get("role").cloned().unwrap_or(Value::Null),
                "content": shaped,
            })
        })
        .collect::<Vec<_>>();
    body.insert("model".to_string(), json!(model));
    body.insert("input".to_string(), Value::Array(input));
    if !system_text.is_empty() {
        body.insert("instructions".to_string(), json!(system_text));
    }
    body.insert(
        "max_output_tokens".to_string(),
        json!(request.max_tokens.unwrap_or(4096)),
    );
    let reasoning_patch_present = request
        .reasoning_patch
        .as_ref()
        .and_then(|patch| patch.get("reasoning"))
        .is_some_and(js_truthy);
    if !reasoning_patch_present {
        body.insert(
            "temperature".to_string(),
            json!(request.temperature.unwrap_or(0.7)),
        );
    }
    url
}

/// Google Gemini.
pub(super) fn gemini_body(wire: &Wire, headers: &mut HeaderMap, body: &mut Map<String, Value>) -> String {
    let Wire { request, base_url, model, api_key, stream, .. } = *wire;
    let messages = &request.messages;
    let gemini_model = model.strip_prefix("models/").unwrap_or(&model).to_string();
    let url = if stream {
        format!(
            "{base_url}/models/{}:streamGenerateContent?alt=sse&key={}",
            encode_uri_component(&gemini_model),
            encode_uri_component(&api_key)
        )
    } else {
        format!(
            "{base_url}/models/{}:generateContent?key={}",
            encode_uri_component(&gemini_model),
            encode_uri_component(&api_key)
        )
    };
    if !api_key.is_empty() {
        insert_header(headers, "x-goog-api-key", &api_key);
    }
    let mut system_bits = Vec::new();
    let mut contents: Vec<Value> = Vec::new();
    for message in messages {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "system" {
            let text = content_to_text(message.get("content").unwrap_or(&Value::Null));
            if !text.is_empty() {
                system_bits.push(text);
            }
            continue;
        }
        let parts = to_gemini_parts(message.get("content").unwrap_or(&Value::Null));
        if parts.is_empty() {
            continue;
        }
        let gemini_role = if role == "assistant" || role == "model" {
            "model"
        } else {
            "user"
        };
        if let Some(last) = contents.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some(gemini_role) {
                if let Some(array) = last.get_mut("parts").and_then(Value::as_array_mut) {
                    array.extend(parts);
                    continue;
                }
            }
        }
        contents.push(json!({ "role": gemini_role, "parts": parts }));
    }
    if contents.is_empty() {
        let text = if system_bits.is_empty() {
            " ".to_string()
        } else {
            system_bits.join("\n\n")
        };
        contents.push(json!({ "role": "user", "parts": [{ "text": text }] }));
        system_bits.clear();
    } else if contents[0].get("role").and_then(Value::as_str) != Some("user") {
        contents.insert(
            0,
            json!({ "role": "user", "parts": [{ "text": "Continue." }] }),
        );
    }
    let mut generation = Map::new();
    generation.insert(
        "temperature".to_string(),
        json!(request.temperature.unwrap_or(0.7)),
    );
    generation.insert(
        "maxOutputTokens".to_string(),
        json!(request.max_tokens.unwrap_or(4096)),
    );
    if request.json_mode {
        generation.insert(
            "responseMimeType".to_string(),
            json!("application/json"),
        );
    }
    let thinking_cap = match request.max_tokens {
        Some(tokens) if tokens != 0 => tokens,
        _ => 4096,
    };
    if let Some(thinking) = policy::gemini_thinking_params(
        request.json_mode,
        Some(&gemini_model),
        request.reasoning_effort.as_deref(),
        Some(thinking_cap),
    ) {
        generation.insert("thinkingConfig".to_string(), thinking);
    }
    body.insert("contents".to_string(), Value::Array(contents));
    body.insert(
        "generationConfig".to_string(),
        Value::Object(generation),
    );
    if !system_bits.is_empty() {
        body.insert(
            "systemInstruction".to_string(),
            json!({ "parts": [{ "text": system_bits.join("\n\n") }] }),
        );
    }
    url
}

fn content_to_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .map(|part| part.get("text").map(js_string).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn image_mime(header: &str, allow_jpg: bool) -> String {
    let lower = header.to_lowercase();
    let Some(rest) = lower.strip_prefix("image/") else {
        return "image/png".to_string();
    };
    let kind: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    let valid = match kind.as_str() {
        "png" | "jpeg" | "webp" | "gif" => true,
        "jpg" => allow_jpg,
        _ => false,
    };
    if !valid {
        return "image/png".to_string();
    }
    if kind == "jpg" {
        "image/jpeg".to_string()
    } else {
        format!("image/{kind}")
    }
}

fn data_url_parts(url: &str) -> Option<(&str, &str)> {
    if !url.starts_with("data:") {
        return None;
    }
    let comma = url.find(',')?;
    Some((&url[5..comma], &url[comma + 1..]))
}

fn to_gemini_parts(content: &Value) -> Vec<Value> {
    match content {
        Value::String(text) => {
            if text.is_empty() {
                Vec::new()
            } else {
                vec![json!({ "text": text })]
            }
        }
        Value::Array(items) => items
            .iter()
            .map(|part| {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    return json!({ "text": part.get("text").cloned().unwrap_or(Value::Null) });
                }
                let url = part
                    .get("image_url")
                    .and_then(|image| image.get("url"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some((header, data)) = data_url_parts(url) {
                    json!({
                        "inlineData": {
                            "mimeType": image_mime(header, true),
                            "data": data,
                        }
                    })
                } else if !url.is_empty() {
                    json!({ "text": format!("[image: {url}]") })
                } else {
                    json!({ "text": "" })
                }
            })
            .filter(|part| {
                part.get("text").is_some_and(js_truthy) || part.get("inlineData").is_some()
            })
            .collect(),
        _ => Vec::new(),
    }
}
