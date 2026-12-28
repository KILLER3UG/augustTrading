//! Runs a subscription program on this computer (`claude`, `codex`, `gemini`) as an AI provider.
//! The safety rules:
//!
//! - Only these three programs can run. Any other path, URL or flag is refused.
//! - No shell is ever started. An npm `.cmd` file on Windows is read to run `node.exe <script>`.
//! - The prompt goes in through `stdin`, never as an argument. Model ids allow only
//!   `[A-Za-z0-9._:/-]` and cannot start with `-`.
//! - Stop ends the program at once.

mod detect;
mod input;
mod launch;
mod run;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

pub use self::detect::{detect_cli_backends, CliBackendStatus, CliCapabilities};
pub use self::input::{build_cli_args, format_messages_as_prompt, validate_model_arg};
pub use self::launch::{parse_npm_cmd_shim_script, resolve_cli_launch, ResolvedCliLaunch};
pub use self::run::{decode_utf8_chunk, run_cli_chat};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliBackend {
    Claude,
    Codex,
    Gemini,
}

impl CliBackend {
    pub const ALL: [Self; 3] = [Self::Claude, Self::Codex, Self::Gemini];

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Gemini => "gemini",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude CLI",
            Self::Codex => "Codex CLI",
            Self::Gemini => "Gemini CLI",
        }
    }

    pub fn base_url(self) -> &'static str {
        match self {
            Self::Claude => "cli://claude",
            Self::Codex => "cli://codex",
            Self::Gemini => "cli://gemini",
        }
    }

    pub fn parse_allowlisted(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim().trim_end_matches('/').to_lowercase();
        match trimmed.as_str() {
            "cli://claude" | "claude" => Ok(Self::Claude),
            "cli://codex" | "codex" => Ok(Self::Codex),
            "cli://gemini" | "gemini" => Ok(Self::Gemini),
            _ => Err(format!(
                "refusing unapproved local CLI backend '{raw}'; only cli://claude, cli://codex, and cli://gemini are allowed"
            )),
        }
    }
}
