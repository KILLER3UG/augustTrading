//! Repairs the arguments a model sends to a tool: broken JSON, numbers as text, wrong capitals.
//! Also hashes arguments and logs the repairs. Twin of
//! `src/services/analysis/toolArgCoercionCore.ts`: change both. The tests replay
//! `tests/fixtures/tool_arg_coercion.json`, which `scripts/export-rust-parity-fixtures.ts` writes
//! from the TypeScript.
//!
//! It has its own JSON reader and writer, because `serde_json` refuses `1e400`, cannot hold NaN,
//! infinity or `undefined`, and writes some numbers differently.
//!
//! Where JavaScript behaves differently:
//!
//! - A repeated key keeps its first place and its last value.
//! - Number-like keys come first when an object is written, in ascending order.
//! - `undefined` is dropped from objects and becomes `null` in arrays.
//! - `-0` is kept, and written as `0`.
//! - Whitespace is JavaScript's set (`is_js_whitespace`).
//! - `Math.max` passes NaN on (`js_math_max`).
//! - Half of a character pair becomes U+FFFD, because Rust text cannot hold it.
//!
//! Known difference: the TypeScript sorts keys with `localeCompare`, this one by UTF-16 unit. Keys
//! such as `"B"` and `"a"` can therefore give another hash.

mod audit;
mod coerce;
mod hash;
mod js_value;
mod json_read;
mod json_write;
mod numbers;
mod rejection;
#[cfg(test)]
mod tests;
mod tolerant;

pub use self::audit::{
    coercion_audit_log, record_coercion_audit, reset_coercion_audit_for_tests, CoercionAuditRecord,
};
pub use self::coerce::{coerce_tool_arguments, CoercedToolArgs};
pub use self::hash::canonicalize_args_for_hash;
pub use self::js_value::JsValue;
pub use self::json_write::js_json_stringify;
pub use self::rejection::{
    format_typed_repair_rejection, stamp_auto_repair_budget_on_rejection, StampedRejection,
    TypedRepairRejectionInput,
};
pub use self::tolerant::{parse_tolerant_json_object, strip_json_markdown_fences};
