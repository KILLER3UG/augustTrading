//! Runs the program and passes its output on.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdout, Command};
use tokio::sync::mpsc::UnboundedSender;

use crate::provider::{
    CancellationRegistry, ProviderChunk, ProviderError, ProviderRequest, ProviderResponse,
};

use super::{
    build_cli_args, format_messages_as_prompt, resolve_cli_launch, validate_model_arg, CliBackend,
};

const CLI_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

/// Takes the request out of the registry when the run ends, however it ends.
struct CancelGuard<'a> {
    registry: &'a CancellationRegistry,
    id: Option<String>,
}

impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.as_deref() {
            self.registry.release(id);
        }
    }
}

/// Decodes UTF-8 and keeps an incomplete character in `pending` until the next chunk.
pub fn decode_utf8_chunk(pending: &mut Vec<u8>, incoming: &[u8], flush_eof: bool) -> String {
    pending.extend_from_slice(incoming);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    out.push_str(std::str::from_utf8(&pending[..valid_up_to]).unwrap_or_default());
                }
                match err.error_len() {
                    Some(bad_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid_up_to + bad_len);
                    }
                    None => {
                        pending.drain(..valid_up_to);
                        if flush_eof && !pending.is_empty() {
                            out.push('\u{FFFD}');
                            pending.clear();
                        }
                        break;
                    }
                }
            }
        }
    }
    out
}

/// The program, ready to start.
fn command_for(backend: CliBackend, selected_model: &str) -> Result<Command, ProviderError> {
    let model = validate_model_arg(selected_model).map_err(ProviderError::Config)?;
    let launch = resolve_cli_launch(backend).ok_or_else(|| {
        ProviderError::Config(format!(
            "{} is not installed on PATH. Install it and sign in before using this provider.",
            backend.label()
        ))
    })?;
    let mut command = Command::new(&launch.program);
    command
        .args(&launch.prefix_args)
        .args(build_cli_args(backend, model.as_deref()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(command)
}

/// Reads the answer to its end, and sends each piece to the screen as it comes.
async fn read_answer(
    mut stdout: ChildStdout,
    request: &ProviderRequest,
    sender: Option<&UnboundedSender<ProviderChunk>>,
) -> std::io::Result<String> {
    let mut answer = String::new();
    let mut pending = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let count = stdout.read(&mut buffer).await?;
        let is_end = count == 0;
        let text = decode_utf8_chunk(&mut pending, &buffer[..count], is_end);
        if answer.len() + text.len() <= MAX_OUTPUT_BYTES {
            answer.push_str(&text);
        }
        if let Some(sender) = sender.filter(|_| request.stream && !text.is_empty()) {
            let _ = sender.send(ProviderChunk {
                request_id: request.request_id.clone(),
                kind: "text".into(),
                delta: text,
            });
        }
        if is_end {
            return Ok(answer);
        }
    }
}

/// Runs one program and sends its output to `sender`. Ends it on Stop or after the time limit.
pub async fn run_cli_chat(
    request: &ProviderRequest,
    cancellations: &CancellationRegistry,
    sender: Option<&UnboundedSender<ProviderChunk>>,
) -> Result<ProviderResponse, ProviderError> {
    let backend =
        CliBackend::parse_allowlisted(&request.config.base_url).map_err(ProviderError::Config)?;
    let name = backend.label();
    let mut command = command_for(backend, &request.config.selected_model)?;
    let prompt = format_messages_as_prompt(&request.messages);
    if prompt.trim().is_empty() {
        return Err(ProviderError::Config("Prompt cannot be empty.".into()));
    }

    let id = request.request_id.clone();
    let stop = id.as_deref().map(|id| cancellations.register(id)).unwrap_or_default();
    let _cancel_guard = CancelGuard { registry: cancellations, id };
    let mut child = command
        .spawn()
        .map_err(|e| ProviderError::Config(format!("Could not start {name}: {e}")))?;
    let (Some(mut stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err(ProviderError::Config(format!("Could not start {name}: no input or output")));
    };

    // The prompt goes in from its own task. One over 64 KB would otherwise block while the program
    // waits for its output to be read.
    let write_prompt = tokio::spawn(async move {
        let written = stdin.write_all(prompt.as_bytes()).await;
        let _ = stdin.shutdown().await;
        written
    });
    let read_errors = tokio::spawn(async move {
        let mut bytes = Vec::new();
        let _ = stderr.take(8192).read_to_end(&mut bytes).await;
        String::from_utf8_lossy(&bytes).trim().to_owned()
    });

    let finish = async {
        let answer = read_answer(stdout, request, sender).await.map_err(|e| ProviderError::Stream {
            message: format!("{name} stream read error: {e}"),
            status: None,
        })?;
        let status = child
            .wait()
            .await
            .map_err(|e| ProviderError::Config(format!("{name} process wait failed: {e}")))?;
        Ok((answer, status))
    };
    let finished = tokio::select! {
        _ = stop.cancelled() => Err(ProviderError::Cancelled),
        _ = tokio::time::sleep(CLI_TIMEOUT) => Err(ProviderError::Timeout),
        finished = finish => finished,
    };
    let (answer, status) = match finished {
        Ok(finished) => finished,
        Err(error) => {
            write_prompt.abort();
            let _ = child.kill().await;
            return Err(error);
        }
    };

    let written = write_prompt.await;
    let error_text = read_errors.await.unwrap_or_default();
    if !status.success() {
        return Err(ProviderError::Config(if error_text.is_empty() {
            format!("{name} exited with status {status}")
        } else {
            format!("{name} failed: {error_text}")
        }));
    }
    match written {
        // A program may answer without reading all of the prompt.
        Ok(Err(error)) if error.kind() != std::io::ErrorKind::BrokenPipe => {
            return Err(ProviderError::Config(format!("{name} failed while reading prompt: {error}")));
        }
        _ => {}
    }
    Ok(ProviderResponse {
        text: answer.trim().to_owned(),
        reasoning: String::new(),
        usage: None,
        finish_reason: Some("stop".into()),
        tool_calls: Vec::new(),
        assistant_message: None,
    })
}
