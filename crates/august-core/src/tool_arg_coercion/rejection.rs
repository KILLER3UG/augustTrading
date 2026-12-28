//! What a model is told when its arguments could not be repaired.

use crate::js::js_max;

use super::js_value::{entry_get, JsValue};
use super::json_read::parse_js_json;
use super::json_write::js_json_stringify;

/// The fields `formatTypedRepairRejection` reads. `field` and `message` are
/// absent when JS has `undefined`/`null`.
#[derive(Debug, Clone, PartialEq)]
pub struct TypedRepairRejectionInput {
    pub tool: String,
    pub error_code: String,
    pub field: Option<String>,
    pub expected_constraint: String,
    pub repair_hint: String,
    pub auto_repair_remaining: f64,
    pub message: Option<String>,
}

const EXHAUSTED_REPAIR_HINT: &str = "Auto-repair budget exhausted for this turn (autoRepairRemaining=0). Do NOT retry this tool — synthesize your verdict or Wait/decline_trade from verified data.";

/// Compact machine-readable repair payload, keeping the
/// `{tool} rejected: ...` message text for legacy substring checks.
pub fn format_typed_repair_rejection(input: &TypedRepairRejectionInput) -> String {
    let remaining = js_max(0.0, input.auto_repair_remaining.floor());
    let repair_hint = if remaining > 0.0 {
        input.repair_hint.clone()
    } else {
        EXHAUSTED_REPAIR_HINT.to_string()
    };
    let message = match &input.message {
        Some(message) => message.clone(),
        None => format!("{} rejected: {}", input.tool, input.expected_constraint),
    };
    let mut entries: Vec<(String, JsValue)> = vec![
        ("ok".to_string(), JsValue::Bool(false)),
        (
            "kind".to_string(),
            JsValue::String("typed_repair_rejection".to_string()),
        ),
        ("tool".to_string(), JsValue::String(input.tool.clone())),
        (
            "errorCode".to_string(),
            JsValue::String(input.error_code.clone()),
        ),
    ];
    if let Some(field) = &input.field {
        if !field.is_empty() {
            entries.push(("field".to_string(), JsValue::String(field.clone())));
        }
    }
    entries.push((
        "expectedConstraint".to_string(),
        JsValue::String(input.expected_constraint.clone()),
    ));
    entries.push(("repairHint".to_string(), JsValue::String(repair_hint)));
    entries.push((
        "autoRepairRemaining".to_string(),
        JsValue::Number(remaining),
    ));
    entries.push(("message".to_string(), JsValue::String(message)));
    js_json_stringify(&JsValue::Object(entries)).unwrap_or_default()
}

/// The stamped content plus whether it was a typed repair payload.
#[derive(Debug, Clone, PartialEq)]
pub struct StampedRejection {
    pub content: String,
    pub is_typed_repair: bool,
}

fn entry_opt_string(entries: &[(String, JsValue)], key: &str) -> Option<String> {
    match entry_get(entries, key) {
        Some(JsValue::String(text)) => Some(text.clone()),
        _ => None,
    }
}

/// Update `autoRepairRemaining` in a refusal that is already text, also when a sentence stands
/// before the `{`.
pub fn stamp_auto_repair_budget_on_rejection(
    content: &str,
    auto_repair_remaining: f64,
) -> StampedRejection {
    let rewrite = |json_text: &str| -> Option<String> {
        let parsed = parse_js_json(json_text)?;
        let JsValue::Object(entries) = parsed else {
            return None;
        };
        if entry_get(&entries, "kind")
            != Some(&JsValue::String("typed_repair_rejection".to_string()))
        {
            return None;
        }
        let tool = entry_opt_string(&entries, "tool")?;
        let error_code = entry_opt_string(&entries, "errorCode")
            .unwrap_or_else(|| "validation_failed".to_string());
        let field = entry_opt_string(&entries, "field");
        let expected_constraint = entry_opt_string(&entries, "expectedConstraint")
            .unwrap_or_else(|| "valid arguments".to_string());
        let repair_hint = entry_opt_string(&entries, "repairHint")
            .unwrap_or_else(|| "Fix the invalid field and retry once.".to_string());
        let message = entry_opt_string(&entries, "message");
        Some(format_typed_repair_rejection(&TypedRepairRejectionInput {
            tool,
            error_code,
            field,
            expected_constraint,
            repair_hint,
            auto_repair_remaining,
            message,
        }))
    };

    if let Some(direct) = rewrite(content) {
        return StampedRejection {
            content: direct,
            is_typed_repair: true,
        };
    }
    if let Some(index) = content.find("\n{") {
        if index > 0 {
            let prefix = &content[..index];
            if let Some(tail) = rewrite(&content[index + 1..]) {
                return StampedRejection {
                    content: format!("{prefix}\n{tail}"),
                    is_typed_repair: true,
                };
            }
        }
    }
    StampedRejection {
        content: content.to_string(),
        is_typed_repair: false,
    }
}
