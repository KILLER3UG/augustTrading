//! `provider:*` → `provider_*`. The wire semantics live in
//! `august_runtime::provider`; this module parses the bridge payload, forwards
//! streaming deltas as `provider:chunk` events and maps errors back to the
//! `{ok,status?,code?,message}` shape `electron/main.cjs` returned.

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, State};

use august_runtime::provider::{
    cancel_provider_chat, send_discover_request, send_provider_request, JsonSchema, ProviderChunk,
    ProviderConfig, ProviderError, ProviderRequest,
};

use crate::state::AppState;

use super::{guarded_client, string_field};

fn provider_config(value: &Value) -> ProviderConfig {
    ProviderConfig {
        base_url: string_field(value, "baseUrl"),
        api_key: string_field(value, "apiKey"),
        api_format: string_field(value, "apiFormat"),
        selected_model: string_field(value, "selectedModel"),
        name: value
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_owned),
        thinking_capable: value.get("thinkingCapable").and_then(Value::as_bool),
    }
}

/// The renderer's bridge object, as `providerTransport.cjs` read it.
fn provider_request(value: &Value) -> ProviderRequest {
    let config = value.get("config").unwrap_or(&Value::Null);
    ProviderRequest {
        request_id: value
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        config: provider_config(config),
        messages: value
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        max_tokens: value.get("maxTokens").and_then(Value::as_i64),
        temperature: value.get("temperature").and_then(Value::as_f64),
        json_mode: value
            .get("jsonMode")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        // Only a schema that is actually present counts: the JS checks
        // `request.jsonSchema && request.jsonSchema.schema`.
        json_schema: value.get("jsonSchema").and_then(|schema| {
            let body = schema.get("schema").filter(|body| !body.is_null())?;
            Some(JsonSchema {
                name: schema
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                schema: body.clone(),
            })
        }),
        tools: value.get("tools").and_then(Value::as_array).cloned(),
        // A string ("auto", "none", a named tool) or the object form
        // ({ type: "function", function: { name } }) is forwarded verbatim.
        tool_choice: value.get("toolChoice").filter(|choice| !choice.is_null()).cloned(),
        reasoning_effort: value
            .get("reasoningEffort")
            .and_then(Value::as_str)
            .map(str::to_owned),
        reasoning_patch: value
            .get("reasoningPatch")
            .and_then(Value::as_object)
            .cloned(),
        stream: value.get("stream").and_then(Value::as_bool).unwrap_or(false),
    }
}

/// `{ok:true, text, reasoning, usage?, finishReason?, toolCalls?, assistantMessage?}`.
fn provider_success(response: august_runtime::provider::ProviderResponse) -> Value {
    let mut payload = match serde_json::to_value(response) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    payload.insert("ok".to_owned(), Value::Bool(true));
    Value::Object(payload)
}

/// The failure shape main.cjs returned: `{ok:false, status?, code?, message}`.
fn provider_failure(error: ProviderError) -> Value {
    match error {
        ProviderError::Status { message, status } => {
            json!({ "ok": false, "status": status, "message": message })
        }
        ProviderError::Stream { message, status } => match status {
            Some(status) => json!({ "ok": false, "status": status, "message": message }),
            None => json!({ "ok": false, "message": message }),
        },
        other => json!({ "ok": false, "message": other.to_string() }),
    }
}

/// Send one provider chat; deltas stream to the renderer over `provider:chunk`
/// while the call runs, and the final answer resolves the promise.
#[tauri::command]
pub async fn provider_chat(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, String> {
    let request = provider_request(&request);
    if request.config.api_format == "local_cli" {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<ProviderChunk>();
        let forward = tauri::async_runtime::spawn(async move {
            while let Some(chunk) = receiver.recv().await {
                let _ = app.emit("provider:chunk", &chunk);
            }
        });
        let result =
            august_runtime::cli_provider::run_cli_chat(&request, &state.cancellations, Some(&sender))
                .await;
        drop(sender);
        let _ = forward.await;
        return Ok(match result {
            Ok(response) => provider_success(response),
            Err(error) => provider_failure(error),
        });
    }
    let client = match guarded_client(&request.config.base_url) {
        Ok(client) => client,
        Err(message) => return Ok(json!({ "ok": false, "message": message })),
    };
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<ProviderChunk>();
    let forward = tauri::async_runtime::spawn(async move {
        while let Some(chunk) = receiver.recv().await {
            let _ = app.emit("provider:chunk", &chunk);
        }
    });
    let result =
        send_provider_request(&client, &request, Some(&sender), &state.cancellations).await;
    drop(sender);
    let _ = forward.await;
    Ok(match result {
        Ok(response) => provider_success(response),
        Err(error) => provider_failure(error),
    })
}

/// Abort an in-flight chat by request id; `false` when nothing was in flight.
#[tauri::command]
pub fn provider_cancel(state: State<'_, AppState>, request_id: String) -> bool {
    cancel_provider_chat(&state.cancellations, &request_id)
}

/// `{ok, status, body}` on a completed discovery chain, or `{ok:false, message}`
/// when the configuration/URL is refused or the chain timed out.
#[tauri::command]
pub async fn provider_discover(config: Value) -> Value {
    let config = ProviderConfig {
        base_url: string_field(&config, "baseUrl"),
        api_key: string_field(&config, "apiKey"),
        api_format: string_field(&config, "apiFormat"),
        selected_model: String::new(),
        name: config
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_owned),
        thinking_capable: None,
    };
    if config.api_format == "local_cli" {
        return json!({ "ok": true, "status": 200, "body": "{\"data\":[]}" });
    }
    let client = match guarded_client(&config.base_url) {
        Ok(client) => client,
        Err(message) => return json!({ "ok": false, "message": message }),
    };
    match send_discover_request(&client, &config).await {
        Ok(result) => json!({
            "ok": result.ok,
            "status": result.status,
            "body": result.body,
        }),
        Err(error) => json!({ "ok": false, "message": error.to_string() }),
    }
}
