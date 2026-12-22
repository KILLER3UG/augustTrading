//! `repo:*` → `repo_*`. Ported from the `setupRepoBridge` handlers in
//! `electron/main.cjs`.
//!
//! `repo_setup` clones the owner's `AUGUSTTRADING_CLONE_URL` into
//! `<appData>/harness-src`, installs and builds it in the background, and
//! switches the window onto that build (the path, record and serving rules
//! live in `crate::selfhost`).
//!
//! The file operations work on the active checkout (`AUGUSTTRADING_REPO` in
//! dev, the self-hosted clone in the installed app). Every path goes through
//! `crate::repo_sandbox` › `resolve_repo_path`; every write leaves a copy of
//! the old bytes under `.august-checkpoints/` and names it in the receipt, so
//! a human can put them back by hand (the app has no restore path, and does
//! not promise one). `repo_apply` is the gate: `npm run typecheck` in dev,
//! `npm run build` + reload when self-hosted, run in the background like
//! setup because a desk tool call is capped at 20 s.

use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::repo_sandbox::{resolve_repo_path, RepoPath};
use crate::selfhost::{self, ApplyJob, CheckoutView, Phase, SelfHost, SelfHostRecord, SetupPlan, SetupProgress};

/// The event every setup step publishes; `tauriBridge.ts` › `TAURI_EVENTS`.
pub const SETUP_PROGRESS_EVENT: &str = "repo-setup:progress";

const CLONE_TIMEOUT: Duration = Duration::from_secs(600);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(900);
const BUILD_TIMEOUT: Duration = Duration::from_secs(600);
const APPLY_TIMEOUT: Duration = Duration::from_secs(300);
const OUTPUT_TAIL: usize = 8000;
/// Largest file `repo_read` returns and `repo_write` accepts (Electron's cap).
const FILE_CAP: u64 = 200 * 1024;
/// Most entries one `repo_list` returns.
const LIST_CAP: usize = 200;
const CHECKPOINT_DIR: &str = ".august-checkpoints";

/// `path.resolve` without touching the filesystem.
fn absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        match env::current_dir() {
            Ok(cwd) => cwd.join(path),
            Err(_) => path.to_path_buf(),
        }
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

fn env_repo() -> Option<PathBuf> {
    env::var("AUGUSTTRADING_REPO")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .map(|value| absolute(Path::new(&value)))
}

/// The active checkout: `AUGUSTTRADING_REPO`, else the recorded self-hosted
/// clone (installed app only).
pub(crate) fn repo_root(host: &SelfHost) -> Option<PathBuf> {
    selfhost::resolve_checkout(env_repo(), tauri::is_dev(), Some(&host.data_dir))
}

/// Main.cjs's object for a call that arrives with no active checkout.
fn no_checkout() -> Value {
    json!({
        "ok": false,
        "error": "no checkout is active: in dev set AUGUSTTRADING_REPO; in the installed app run repo_setup once (owner sets AUGUSTTRADING_CLONE_URL)",
    })
}

fn refused(error: impl Into<String>) -> Value {
    json!({ "ok": false, "error": error.into() })
}

/// The repo-relative path as the receipt names it.
fn rel_of(root: &Path, abs: &Path) -> String {
    abs.strip_prefix(root)
        .map(|inside| inside.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
        .unwrap_or_else(|_| abs.display().to_string())
}

fn running_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `{ok:true, available, mode, reason?, cloneUrlConfigured}` or, with a
/// checkout, its root, mode and what the window serves. `setup` is the
/// background job's progress.
#[tauri::command]
pub fn repo_info(app: AppHandle, host: State<'_, SelfHost>) -> Value {
    let setup = host.progress();
    match repo_root(&host) {
        None => {
            let reason = if tauri::is_dev() {
                "AUGUSTTRADING_REPO is not set".to_owned()
            } else {
                selfhost::BundledReason::NoCheckout.describe()
            };
            json!({
                "ok": true,
                "available": false,
                "mode": "bundled",
                "reason": reason,
                "cloneUrlConfigured": selfhost::clone_url_from_env().is_some(),
                "setup": setup,
            })
        }
        Some(root) if tauri::is_dev() => json!({
            "ok": true,
            "available": true,
            "root": root.display().to_string(),
            "mode": "dev",
            "serving": "dev-server",
            "setup": setup,
        }),
        Some(root) => {
            let decision = selfhost::serving_dist(&host.data_dir, &running_version(&app));
            let served = host.serving.read().unwrap_or_else(|e| e.into_inner()).is_some();
            json!({
                "ok": true,
                "available": true,
                "root": root.display().to_string(),
                "mode": "self-hosted",
                "serving": if served { "checkout" } else { "bundled" },
                "servingReason": decision.err().map(|reason| reason.describe()),
                "setup": setup,
            })
        }
    }
}

/// `{ok, path, entries:[{path, dir}], truncated}` for a folder of the
/// checkout; the root when `rel` is empty. Environment files are not listed.
#[tauri::command]
pub fn repo_list(host: State<'_, SelfHost>, rel: Option<String>) -> Value {
    let Some(root) = repo_root(&host) else {
        return no_checkout();
    };
    list_dir(&root, rel.as_deref())
}

fn list_dir(root: &Path, rel: Option<&str>) -> Value {
    let at_root = matches!(rel.map(str::trim), None | Some("" | "." | "./" | "/"));
    let target = if at_root {
        RepoPath { abs: root.to_path_buf(), rel: String::new() }
    } else {
        match resolve_repo_path(root, rel.unwrap_or_default()) {
            Ok(path) => path,
            Err(error) => return refused(error),
        }
    };
    let read = match fs::read_dir(&target.abs) {
        Ok(read) => read,
        Err(error) => return refused(format!("list failed: {error}")),
    };
    let mut entries: Vec<(String, bool)> = read
        .filter_map(Result::ok)
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name, entry.file_type().map(|t| t.is_dir()).unwrap_or(false))
        })
        .filter(|(name, _)| !name.to_ascii_lowercase().starts_with(".env"))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let truncated = entries.len() > LIST_CAP;
    let prefix = if target.rel.is_empty() { String::new() } else { format!("{}/", target.rel) };
    let entries: Vec<Value> = entries
        .into_iter()
        .take(LIST_CAP)
        .map(|(name, dir)| json!({ "path": format!("{prefix}{name}"), "dir": dir }))
        .collect();
    json!({ "ok": true, "path": target.rel, "entries": entries, "truncated": truncated })
}

/// `{ok, path, content}` for one UTF-8 text file of at most 200 KB.
#[tauri::command]
pub fn repo_read(host: State<'_, SelfHost>, rel: String) -> Value {
    let Some(root) = repo_root(&host) else {
        return no_checkout();
    };
    read_file(&root, &rel)
}

fn read_file(root: &Path, rel: &str) -> Value {
    let target = match resolve_repo_path(root, rel) {
        Ok(path) => path,
        Err(error) => return refused(error),
    };
    let meta = match fs::metadata(&target.abs) {
        Ok(meta) => meta,
        Err(error) => return refused(format!("read failed: {error}")),
    };
    if meta.is_dir() {
        return refused(format!("{} is a folder — call repo_read with no path, or list it", target.rel));
    }
    if meta.len() > FILE_CAP {
        return refused("file is larger than 200 KB");
    }
    match fs::read(&target.abs).map(String::from_utf8) {
        Ok(Ok(content)) => json!({ "ok": true, "path": target.rel, "content": content }),
        Ok(Err(_)) => refused(format!("{} is not UTF-8 text", target.rel)),
        Err(error) => refused(format!("read failed: {error}")),
    }
}

/// Replace one text file. The old bytes are copied to
/// `.august-checkpoints/<stamp>/<path>` first, then the new content lands
/// through a temp file and a rename, so a reader never sees half a file.
#[tauri::command]
pub fn repo_write(host: State<'_, SelfHost>, rel: String, content: String) -> Value {
    let Some(root) = repo_root(&host) else {
        return no_checkout();
    };
    if host.progress().running {
        return refused("repo_setup is running in this checkout; write after it finishes");
    }
    let stamp = format!("{}-{}", now_ms(), host.write_count() + 1);
    let receipt = write_file(&root, &rel, &content, &stamp);
    if receipt.get("ok") == Some(&Value::Bool(true)) {
        host.note_write();
    }
    receipt
}

fn write_file(root: &Path, rel: &str, content: &str, stamp: &str) -> Value {
    if content.len() as u64 > FILE_CAP {
        return refused("content is larger than 200 KB");
    }
    let target = match resolve_repo_path(root, rel) {
        Ok(path) => path,
        Err(error) => return refused(error),
    };
    if target.abs.is_dir() {
        return refused(format!("{} is a folder, not a file", target.rel));
    }
    let checkpoint = target
        .rel
        .split('/')
        .fold(root.join(CHECKPOINT_DIR).join(stamp), |acc, part| acc.join(part));
    let result = (|| -> std::io::Result<()> {
        if target.abs.is_file() {
            if let Some(parent) = checkpoint.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&target.abs, &checkpoint)?;
        }
        if let Some(parent) = target.abs.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut tmp = target.abs.clone().into_os_string();
        tmp.push(".august-tmp");
        let tmp = PathBuf::from(tmp);
        fs::write(&tmp, content)?;
        fs::rename(&tmp, &target.abs).inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
    })();
    match result {
        Err(error) => refused(format!("write failed: {error}")),
        Ok(()) => json!({
            "ok": true,
            "path": target.rel,
            // A new file has no old bytes, so it has no checkpoint.
            "checkpoint": checkpoint.is_file().then(|| rel_of(root, &checkpoint)),
        }),
    }
}

/// What a `repo_apply` call does, given the last apply job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyAction {
    /// Start a new typecheck/build.
    Start,
    /// A job is running: report its progress, start nothing.
    ReportRunning,
    /// Return the finished job's result (once).
    ReportFinished,
}

/// The `repo_apply` policy. `wrote_since_start` is true when a `repo_write`
/// landed after the last job began, so its result no longer describes the
/// files on disk.
pub fn apply_action(job: &ApplyJob, wrote_since_start: bool) -> ApplyAction {
    // A running job owns the slot. A finished result is returned exactly
    // once, and only while it still describes the files on disk: a write after
    // the job began makes it stale, so the next call checks the new bytes
    // instead of reporting "passed" for code it never saw. Once reported, the
    // next call is a fresh run (the caller already has the result).
    if job.progress.running {
        ApplyAction::ReportRunning
    } else if job.progress.ok.is_some() && !job.reported && !wrote_since_start {
        ApplyAction::ReportFinished
    } else {
        ApplyAction::Start
    }
}

/// The gate after an edit. Dev: `npm run typecheck` (the Vite server already
/// applied the save). Self-hosted: `npm run build`, then the window reloads
/// onto the new `dist/`. It runs in the background: the first call starts it,
/// later calls report progress, then the result.
#[tauri::command]
pub fn repo_apply(app: AppHandle, host: State<'_, SelfHost>) -> Value {
    let Some(root) = repo_root(&host) else {
        return no_checkout();
    };
    if host.progress().running {
        return refused("repo_setup is running in this checkout; apply after it finishes");
    }
    let job = host.apply_job();
    let wrote_since_start = host.write_count() > job.writes_at_start;
    match apply_action(&job, wrote_since_start) {
        ApplyAction::ReportRunning => json!({
            "ok": true,
            "running": true,
            "script": job.progress.step,
            "setup": job.progress,
            "note": "The check is still running. Call repo_apply again to follow it; do not report success until it returns ok with applied.",
        }),
        ApplyAction::ReportFinished => {
            host.mark_apply_reported();
            finished_apply(&job)
        }
        ApplyAction::Start => start_apply(&app, &host, root),
    }
}

fn finished_apply(job: &ApplyJob) -> Value {
    let progress = &job.progress;
    if progress.ok == Some(true) {
        json!({
            "ok": true,
            "script": progress.step,
            "applied": job.applied,
            "output": progress.output,
        })
    } else {
        json!({
            "ok": false,
            "script": progress.step,
            "error": progress.error,
            "output": progress.output,
            "note": "Nothing was applied. Fix the error with repo_edit, then call repo_apply again.",
        })
    }
}

fn start_apply(app: &AppHandle, host: &SelfHost, root: PathBuf) -> Value {
    let self_hosted = !tauri::is_dev();
    let script = if self_hosted { "build" } else { "typecheck" };
    let progress = match host.try_begin_apply(now_ms(), script) {
        Ok(progress) => progress,
        Err(running) => return json!({ "ok": true, "running": true, "script": running.step, "setup": running }),
    };
    let job_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let host = job_app.state::<SelfHost>();
        // `--ignore-scripts` runs the named script and SKIPS npm's pre/post
        // hooks around it: a hook is a shell command, a different privilege
        // from "the model may edit the source" (and the manifest that holds
        // hooks is not editable either, see `repo_sandbox`).
        let outcome = run_step("apply", npm(), &["run", "--ignore-scripts", script], &root, APPLY_TIMEOUT).await;
        let applied = match &outcome {
            Err(_) => None,
            Ok(_) if !self_hosted => Some("typechecked; the dev server already applied the save".to_owned()),
            Ok(_) => Some(match host.refresh_serving(&running_version(&job_app)) {
                Ok(_) => {
                    if let Some(window) = job_app.get_webview_window("main") {
                        let _ = window.reload();
                    }
                    "built and reloaded".to_owned()
                }
                Err(reason) => format!("built, but the window serves the bundled build: {}", reason.describe()),
            }),
        };
        host.update_apply(|job| {
            job.applied = applied;
            let p = &mut job.progress;
            p.running = false;
            p.finished_at = Some(now_ms());
            match outcome {
                Ok(output) => {
                    p.ok = Some(true);
                    p.output = output;
                }
                Err(failure) => {
                    p.ok = Some(false);
                    p.error = Some(failure.error);
                    p.output = failure.output;
                }
            }
        });
    });
    json!({
        "ok": true,
        "started": true,
        "running": true,
        "script": script,
        "setup": progress,
        "note": format!("`npm run {script}` runs in the background (often a minute or more). Call repo_apply again to follow it; do not report success until it returns ok with applied."),
    })
}

/// Start (or report) the self-host setup. It returns at once: the clone,
/// install and build take minutes, and a desk tool call is capped at 20 s.
/// Calling it again while the job runs reports its progress; `repo_info`
/// carries the same `setup` object, and every step is published as
/// `repo-setup:progress`.
#[tauri::command]
pub fn repo_setup(app: AppHandle, host: State<'_, SelfHost>) -> Value {
    if host.apply_job().progress.running {
        return refused("repo_apply is running in this checkout; run repo_setup after it finishes");
    }
    let running = host.progress();
    if running.running {
        return json!({ "ok": true, "running": true, "step": running.step, "setup": running });
    }
    if let Some(failed) = host.take_unreported_failure() {
        return json!({
            "ok": false,
            "step": failed.step,
            "error": failed.error,
            "output": failed.output,
            "setup": failed,
            "note": "The last setup failed at this step; nothing is served from the checkout. Fix the cause, then call repo_setup again to retry.",
        });
    }
    let url = selfhost::clone_url_from_env();
    let view = CheckoutView::read(&host.data_dir);
    let root = selfhost::checkout_dir(&host.data_dir).display().to_string();
    match selfhost::plan_setup(tauri::is_dev(), url.as_deref(), &view, &running_version(&app)) {
        Err(error) => json!({ "ok": false, "error": error }),
        Ok(SetupPlan::AlreadyServing) => json!({
            "ok": true,
            "step": "done",
            "root": root,
            "note": "The self-hosted checkout is already built for this version and the window serves it. Edits are applied with repo_apply, not repo_setup.",
        }),
        Ok(plan) => match start_setup(&app, &host, plan, url.unwrap_or_default()) {
            Err(busy) => json!({ "ok": true, "running": true, "step": busy.step, "setup": busy }),
            Ok(progress) => json!({
                "ok": true,
                "started": true,
                "step": progress.step,
                "root": root,
                "setup": progress,
                "note": "Setup runs in the background and takes minutes (clone, npm install, build). Call repo_setup again to follow it; the window reloads onto the new build when it lands. Do not report success until setup.ok is true.",
            }),
        },
    }
}

/// Boot: the installed app with an owner URL and no checkout folder at all
/// installs the self-hosted build in the background (Electron's first-run
/// behaviour). A folder that exists is never retried automatically: a failed
/// install or build, or a stale checkout after an update, waits for an
/// explicit `repo_setup`.
pub fn auto_start(app: &AppHandle) {
    if tauri::is_dev() || env::var("AUGUST_SMOKE_TEST").ok().as_deref() == Some("1") {
        return;
    }
    let Some(url) = selfhost::clone_url_from_env() else {
        return;
    };
    let host = app.state::<SelfHost>();
    if selfhost::checkout_dir(&host.data_dir).exists() {
        return;
    }
    let view = CheckoutView::read(&host.data_dir);
    if let Ok(plan @ SetupPlan::Clone) = selfhost::plan_setup(false, Some(&url), &view, &running_version(app)) {
        let _ = start_setup(app, &host, plan, url);
    }
}

fn start_setup(app: &AppHandle, host: &SelfHost, plan: SetupPlan, url: String) -> Result<SetupProgress, SetupProgress> {
    host.try_begin(now_ms())?;
    let first_step = if plan == SetupPlan::Clone { "clone" } else { "install" };
    let progress = publish(app, host, |p| p.step = Some(first_step.into()));
    let job_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let host = job_app.state::<SelfHost>();
        let finished = match run_setup(&job_app, &host, plan, &url).await {
            Ok(()) => publish(&job_app, &host, |p| {
                p.running = false;
                p.ok = Some(true);
                p.step = Some("done".into());
                p.finished_at = Some(now_ms());
            }),
            Err(failure) => publish(&job_app, &host, |p| {
                p.running = false;
                p.ok = Some(false);
                p.step = Some(failure.step.into());
                p.error = Some(failure.error);
                p.output = failure.output;
                p.finished_at = Some(now_ms());
            }),
        };
        if finished.ok == Some(false) {
            eprintln!(
                "[selfhost] setup failed at {}: {}",
                finished.step.as_deref().unwrap_or("start"),
                finished.error.as_deref().unwrap_or("unknown error"),
            );
        }
    });
    Ok(progress)
}

fn publish(app: &AppHandle, host: &SelfHost, change: impl FnOnce(&mut SetupProgress)) -> SetupProgress {
    let progress = host.update(change);
    let _ = app.emit(SETUP_PROGRESS_EVENT, &progress);
    progress
}

struct StepFailure {
    step: &'static str,
    error: String,
    output: Option<String>,
}

impl StepFailure {
    fn new(step: &'static str, error: impl Into<String>) -> Self {
        Self { step, error: error.into(), output: None }
    }
}

fn save(host: &SelfHost, step: &'static str, record: &SelfHostRecord) -> Result<(), StepFailure> {
    selfhost::write_record(&host.data_dir, record)
        .map_err(|error| StepFailure::new(step, format!("could not write {}: {error}", selfhost::STATE_FILE)))
}

async fn run_setup(app: &AppHandle, host: &SelfHost, plan: SetupPlan, url: &str) -> Result<(), StepFailure> {
    let root = selfhost::checkout_dir(&host.data_dir);
    let version = running_version(app);
    let mut record = SelfHostRecord { clone_url: url.to_owned(), phase: Phase::Cloning, built_for: None, built_at: None };

    if plan == SetupPlan::Clone {
        save(host, "clone", &record)?;
        let target = root.display().to_string();
        // `ext::` runs a command as a transport; `--` ends git's options, so
        // neither the URL nor the target can be read as one.
        run_step(
            "clone",
            "git",
            &["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--", url, &target],
            &host.data_dir,
            CLONE_TIMEOUT,
        )
        .await?;
        if !root.join("package.json").is_file() {
            return Err(StepFailure::new("clone", "the clone has no package.json — AUGUSTTRADING_CLONE_URL must name the August repository"));
        }
    }
    // From here the folder is a checkout. Nothing is served from it until the
    // build below lands, so a failed step leaves the bundled build in place.
    record.phase = Phase::Cloned;
    save(host, "clone", &record)?;
    let _ = host.refresh_serving(&version);

    publish(app, host, |p| p.step = Some("install".into()));
    let install: &[&str] = if root.join("package-lock.json").is_file() {
        &["ci", "--no-audit", "--no-fund"]
    } else {
        &["install", "--no-audit", "--no-fund"]
    };
    run_step("install", npm(), install, &root, INSTALL_TIMEOUT).await?;

    publish(app, host, |p| p.step = Some("build".into()));
    run_step("build", npm(), &["run", "build"], &root, BUILD_TIMEOUT).await?;
    if !root.join("dist").join("index.html").is_file() {
        return Err(StepFailure::new("build", "the build finished but produced no dist/index.html"));
    }

    record.phase = Phase::Ready;
    record.built_for = Some(version.clone());
    record.built_at = Some(now_ms());
    save(host, "build", &record)?;
    host.refresh_serving(&version)
        .map_err(|reason| StepFailure::new("build", reason.describe()))?;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.reload();
    }
    Ok(())
}

fn npm() -> &'static str {
    if cfg!(windows) {
        "npm.cmd"
    } else {
        "npm"
    }
}

/// Run one step to completion (or its timeout) on the async runtime, never
/// the main thread. A step that times out is killed with its future.
async fn run_step(step: &'static str, program: &str, args: &[&str], cwd: &Path, timeout: Duration) -> Result<Option<String>, StepFailure> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command.spawn().map_err(|error| {
        let hint = if error.kind() == std::io::ErrorKind::NotFound {
            format!(" — {program} is not installed or not on PATH")
        } else {
            String::new()
        };
        StepFailure::new(step, format!("could not start {program}: {error}{hint}"))
    })?;
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Err(_) => return Err(StepFailure::new(step, format!("{program} did not finish within {} s", timeout.as_secs()))),
        Ok(Err(error)) => return Err(StepFailure::new(step, format!("{program} failed: {error}"))),
        Ok(Ok(output)) => output,
    };
    let text = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    if output.status.success() {
        return Ok(Some(selfhost::tail(&text, OUTPUT_TAIL)).filter(|tail| !tail.is_empty()));
    }
    Err(StepFailure {
        step,
        error: format!("the {step} step failed: {program} exited with {}", output.status),
        output: Some(selfhost::tail(&text, OUTPUT_TAIL)).filter(|tail| !tail.is_empty()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("august-repo-cmd-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src").join("app.ts"), "export const a = 1;\n").unwrap();
        fs::write(dir.join(".env"), "SECRET=1").unwrap();
        fs::write(dir.join("README.md"), "hi").unwrap();
        dir
    }

    fn job(running: bool, ok: Option<bool>, reported: bool) -> ApplyJob {
        ApplyJob {
            progress: SetupProgress { running, ok, ..SetupProgress::default() },
            reported,
            ..ApplyJob::default()
        }
    }

    #[test]
    fn apply_policy_reports_a_result_once_and_never_a_stale_one() {
        use ApplyAction::*;
        assert_eq!(apply_action(&job(false, None, false), false), Start, "no job yet");
        assert_eq!(apply_action(&job(true, None, false), false), ReportRunning);
        assert_eq!(apply_action(&job(true, None, false), true), ReportRunning, "a write cannot start a second job");
        assert_eq!(apply_action(&job(false, Some(true), false), false), ReportFinished);
        assert_eq!(apply_action(&job(false, Some(false), false), false), ReportFinished, "failures are reported too");
        assert_eq!(apply_action(&job(false, Some(true), false), true), Start, "stale after a write");
        assert_eq!(apply_action(&job(false, Some(false), false), true), Start);
        assert_eq!(apply_action(&job(false, Some(true), true), false), Start, "reported once, then a fresh run");
    }

    #[test]
    fn list_hides_env_files_and_refuses_denied_folders() {
        let root = scratch("list");
        let listed = list_dir(&root, None);
        assert_eq!(listed["ok"], true);
        let paths: Vec<&str> = listed["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["README.md", "src"], "sorted, .env hidden");
        let src = list_dir(&root, Some("src"));
        assert_eq!(src["entries"][0]["path"], "src/app.ts");
        assert_eq!(src["entries"][0]["dir"], false);
        fs::create_dir_all(root.join("node_modules").join("x")).unwrap();
        assert_eq!(list_dir(&root, Some("node_modules"))["ok"], false);
        assert_eq!(list_dir(&root, Some("../"))["ok"], false);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_returns_text_and_refuses_folders_big_files_and_binary_bytes() {
        let root = scratch("read");
        let read = read_file(&root, "src/app.ts");
        assert_eq!(read["ok"], true);
        assert_eq!(read["content"], "export const a = 1;\n");
        assert!(read_file(&root, "src")["error"].as_str().unwrap().contains("folder"));
        assert!(read_file(&root, ".env")["error"].as_str().unwrap().contains("environment"));
        fs::write(root.join("big.ts"), "x".repeat(FILE_CAP as usize + 1)).unwrap();
        assert!(read_file(&root, "big.ts")["error"].as_str().unwrap().contains("200 KB"));
        fs::write(root.join("blob.txt"), [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_file(&root, "blob.txt")["error"].as_str().unwrap().contains("UTF-8"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_checkpoints_the_old_bytes_and_replaces_the_file() {
        let root = scratch("write");
        let receipt = write_file(&root, "src/app.ts", "export const a = 2;\n", "s1");
        assert_eq!(receipt["ok"], true, "{receipt}");
        assert_eq!(receipt["checkpoint"], ".august-checkpoints/s1/src/app.ts");
        assert_eq!(fs::read_to_string(root.join(".august-checkpoints/s1/src/app.ts")).unwrap(), "export const a = 1;\n");
        assert_eq!(fs::read_to_string(root.join("src/app.ts")).unwrap(), "export const a = 2;\n");
        assert!(!root.join("src/app.ts.august-tmp").exists(), "no temp file left behind");
        // A new file has nothing to checkpoint, and its folders are created.
        let created = write_file(&root, "src/new/thing.ts", "x", "s2");
        assert_eq!(created["ok"], true);
        assert_eq!(created["checkpoint"], Value::Null);
        assert_eq!(fs::read_to_string(root.join("src/new/thing.ts")).unwrap(), "x");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_refuses_what_the_sandbox_refuses_and_oversized_content() {
        let root = scratch("write-deny");
        for rel in ["package.json", ".env", "vite.config.ts", "../outside.ts", ".august-checkpoints/s1/src/app.ts", "src"] {
            assert_eq!(write_file(&root, rel, "x", "s")["ok"], false, "{rel:?}");
        }
        assert!(!root.join("package.json").exists());
        let big = "x".repeat(FILE_CAP as usize + 1);
        assert!(write_file(&root, "src/app.ts", &big, "s")["error"].as_str().unwrap().contains("200 KB"));
        assert_eq!(fs::read_to_string(root.join("src/app.ts")).unwrap(), "export const a = 1;\n", "untouched");
        let _ = fs::remove_dir_all(&root);
    }
}
