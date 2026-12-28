//! What the program gets: its arguments and the prompt.

use serde_json::Value;

use super::CliBackend;

/// Checks the model id, so that it can never be read as an option. `None` means the default model.
pub fn validate_model_arg(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("default") {
        return Ok(None);
    }
    if trimmed.len() > 80 {
        return Err("CLI model id is too long (max 80 chars)".into());
    }
    if trimmed.starts_with('-') {
        return Err("CLI model id cannot start with '-'".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
    {
        return Err("CLI model id contains disallowed characters".into());
    }
    Ok(Some(trimmed.to_owned()))
}

/// The arguments of the program. The prompt is never one of them.
pub fn build_cli_args(backend: CliBackend, model: Option<&str>) -> Vec<String> {
    let (before, model_flag, after): (&[&str], &str, &[&str]) = match backend {
        CliBackend::Claude => (&["-p", "--output-format", "text"], "--model", &[]),
        // The `-` for stdin must come last, or Codex refuses the model option after it.
        CliBackend::Codex => (&["exec"], "-m", &["-"]),
        CliBackend::Gemini => (&["-p", ""], "-m", &[]),
    };
    let model = model.map(|model| [model_flag, model]);
    let args = before.iter().copied().chain(model.into_iter().flatten()).chain(after.iter().copied());
    args.map(str::to_owned).collect()
}

/// The messages as one text.
pub fn format_messages_as_prompt(messages: &[Value]) -> String {
    let mut parts = Vec::with_capacity(messages.len());
    for msg in messages {
        let role = msg
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user")
            .to_uppercase();
        let text = match msg.get("content") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        };
        if !text.trim().is_empty() {
            parts.push(format!("[{role}]\n{}", text.trim()));
        }
    }
    parts.join("\n\n")
}
