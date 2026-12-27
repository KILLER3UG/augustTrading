//! Commands to download local models. The work is in `august_runtime::provider`. Progress goes out
//! as `local-models:progress` events with `{requestId, status, total?, completed?}`.

use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use august_runtime::provider::{pull_local_model, PullProgress, PullRequest};

use crate::state::AppState;

use super::{guarded_client, string_field};

/// Download a model. Answers when it is finished; the events show the progress.
#[tauri::command]
pub async fn local_models_pull(
    app: AppHandle,
    state: State<'_, AppState>,
    req: Value,
) -> Result<Value, String> {
    let request = PullRequest {
        base_url: string_field(&req, "baseUrl"),
        model: string_field(&req, "model"),
        request_id: string_field(&req, "requestId"),
    };
    let client = match guarded_client(&request.base_url) {
        Ok(client) => client,
        Err(message) => return Ok(json_failure(&message)),
    };
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<PullProgress>();
    let forward = tauri::async_runtime::spawn(async move {
        while let Some(progress) = receiver.recv().await {
            let _ = app.emit("local-models:progress", &progress);
        }
    });
    let outcome = pull_local_model(&client, &request, Some(&sender), &state.cancellations).await;
    drop(sender);
    let _ = forward.await;
    Ok(serde_json::to_value(outcome).unwrap_or_else(|_| json_failure("Pull failed.")))
}

/// Abort a pull by request id; `false` when nothing was in flight.
#[tauri::command]
pub fn local_models_cancel(state: State<'_, AppState>, request_id: String) -> bool {
    state.cancellations.cancel(&request_id)
}

fn json_failure(message: &str) -> Value {
    serde_json::json!({ "ok": false, "message": message })
}
