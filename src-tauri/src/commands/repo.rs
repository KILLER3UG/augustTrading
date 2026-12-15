//! `repo:*` → `repo_*`. Ported from the `setupRepoBridge` handlers in
//! `electron/main.cjs`.
//!
//! SCOPE: `repo_info` and `repo_setup` are real ports. `repo_setup` clones the
//! owner's `AUGUSTTRADING_CLONE_URL` into `<appData>/harness-src`, installs and
//! builds it in the background, and switches the window onto that build (the
//! path, record and serving rules live in `crate::selfhost`). The file
//! operations are NOT ported to Rust yet: they return Electron's own
//! unavailable object when no checkout resolves, and a clear "not wired" object
//! when one does. The sandbox that guards those paths
//! (`shared/repoSandbox.cjs`) is security-critical, and a half-ported
//! containment check would be worse than none.

use std::env;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::selfhost::{self, CheckoutView, Phase, SelfHost, SelfHostRecord, SetupPlan, SetupProgress};

/// The event every setup step publishes; `tauriBridge.ts` › `TAURI_EVENTS`.
pub const SETUP_PROGRESS_EVENT: &str = "repo-setup:progress";

const CLONE_TIMEOUT: Duration = Duration::from_secs(600);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(900);
const BUILD_TIMEOUT: Duration = Duration::from_secs(600);
const OUTPUT_TAIL: usize = 8000;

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
fn repo_root(host: &SelfHost) -> Option<PathBuf> {
    selfhost::resolve_checkout(env_repo(), tauri::is_dev(), Some(&host.data_dir))
}

/// Main.cjs's object for a call that arrives with no active checkout.
fn no_checkout() -> Value {
    json!({
        "ok": false,
        "error": "no checkout is active: in dev set AUGUSTTRADING_REPO; in the installed app run repo_setup once (owner sets AUGUSTTRADING_CLONE_URL)",
    })
}

/// The checkout exists, but the operation itself is not ported.
fn not_wired() -> Value {
    json!({
        "ok": false,
        "error": "the repo bridge is not wired in the Tauri shell yet",
    })
}

fn unavailable(host: &SelfHost) -> Value {
    match repo_root(host) {
        None => no_checkout(),
        Some(_) => not_wired(),
    }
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

#[tauri::command]
pub fn repo_list(host: State<'_, SelfHost>, rel: Option<String>) -> Value {
    let _ = rel;
    unavailable(&host)
}

#[tauri::command]
pub fn repo_read(host: State<'_, SelfHost>, rel: String) -> Value {
    let _ = rel;
    unavailable(&host)
}

#[tauri::command]
pub fn repo_write(host: State<'_, SelfHost>, rel: String, content: String) -> Value {
    let _ = (rel, content);
    unavailable(&host)
}

#[tauri::command]
pub fn repo_apply(host: State<'_, SelfHost>) -> Value {
    unavailable(&host)
}

/// Start (or report) the self-host setup. It returns at once: the clone,
/// install and build take minutes, and a desk tool call is capped at 20 s.
/// Calling it again while the job runs reports its progress; `repo_info`
/// carries the same `setup` object, and every step is published as
/// `repo-setup:progress`.
#[tauri::command]
pub fn repo_setup(app: AppHandle, host: State<'_, SelfHost>) -> Value {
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
async fn run_step(step: &'static str, program: &str, args: &[&str], cwd: &Path, timeout: Duration) -> Result<(), StepFailure> {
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
    if output.status.success() {
        return Ok(());
    }
    let text = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    Err(StepFailure {
        step,
        error: format!("the {step} step failed: {program} exited with {}", output.status),
        output: Some(selfhost::tail(&text, OUTPUT_TAIL)).filter(|tail| !tail.is_empty()),
    })
}
