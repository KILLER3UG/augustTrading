//! Self-hosting for the installed app (`AUGUSTTRADING_CLONE_URL`, O-165).
//!
//! The owner names a repository with the `AUGUSTTRADING_CLONE_URL` environment
//! variable. `repo_setup` (or the first boot that finds no checkout) clones it
//! into `<appData>/harness-src`, installs and builds it, and the main window
//! then serves that checkout's `dist/` in place of the installer's embedded
//! build. The model never chooses the URL: the tool takes no arguments and the
//! URL is read from the environment here.
//!
//! STATE. `<appData>/harness-state.json` records which URL was cloned, whether
//! the last build finished, and the app version that built it. It lives
//! OUTSIDE the checkout, so an edit through the repo tools cannot forge it.
//!
//! UPDATES. The updater replaces the installed bundle, never the clone. A
//! checkout built by another app version is not served: the window falls back
//! to the bundled build, while the clone and its edits stay untouched and the
//! repo tools still resolve it. The owner brings the checkout to the new
//! version (e.g. `git pull` in `harness-src`) and runs `repo_setup` again,
//! which rebuilds it and stamps the running version. The app never pulls,
//! resets or deletes the clone itself.
//!
//! SERVING. [`SelfHostedAssets`] wraps the embedded assets, so the checkout's
//! build is served on the same `tauri://` origin: IPC, the CSP and the
//! webview's storage do not change when the window switches builds.

use std::borrow::Cow;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{App, Assets, Runtime};

/// The checkout's folder name under the app data directory.
pub const CHECKOUT_DIR: &str = "harness-src";
/// The persisted record, beside (never inside) the checkout.
pub const STATE_FILE: &str = "harness-state.json";

pub fn checkout_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(CHECKOUT_DIR)
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

/// How far the last setup got.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// The clone was started; the folder may not hold a full checkout yet.
    Cloning,
    /// The checkout exists; its build has not (or not yet) succeeded.
    Cloned,
    /// The build succeeded for `built_for`.
    Ready,
}

/// `<appData>/harness-state.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfHostRecord {
    /// The URL this checkout was cloned from.
    pub clone_url: String,
    pub phase: Phase,
    /// The app version whose shell built `dist/` (set with `Ready`).
    #[serde(default)]
    pub built_for: Option<String>,
    /// Epoch ms of the last successful build.
    #[serde(default)]
    pub built_at: Option<u64>,
}

/// The record, or `None` when it is absent or unreadable. A malformed record
/// is treated as absent: nothing is served from a checkout it cannot vouch for.
pub fn read_record(data_dir: &Path) -> Option<SelfHostRecord> {
    let text = fs::read_to_string(state_path(data_dir)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Write the record atomically (temp file + rename).
pub fn write_record(data_dir: &Path, record: &SelfHostRecord) -> io::Result<()> {
    fs::create_dir_all(data_dir)?;
    let target = state_path(data_dir);
    let tmp = target.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(record).map_err(io::Error::other)?;
    fs::write(&tmp, text)?;
    fs::rename(&tmp, &target)
}

/// The owner's `AUGUSTTRADING_CLONE_URL`, trimmed, or `None` when unset/blank.
pub fn clone_url_from_env() -> Option<String> {
    std::env::var("AUGUSTTRADING_CLONE_URL")
        .ok()
        .map(|url| url.trim().to_owned())
        .filter(|url| !url.is_empty())
}

/// Refuse a URL git could read as an option or a command transport. The
/// owner sets it, but it still reaches a process argument list.
pub fn validate_clone_url(url: &str) -> Result<(), String> {
    if url.starts_with('-') {
        return Err("AUGUSTTRADING_CLONE_URL must not start with '-'".into());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("AUGUSTTRADING_CLONE_URL must be one URL with no spaces or control characters".into());
    }
    if url.to_ascii_lowercase().starts_with("ext::") {
        return Err("AUGUSTTRADING_CLONE_URL may not use git's ext:: transport".into());
    }
    Ok(())
}

/// Why the window serves the installer's own build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BundledReason {
    /// No setup has been recorded.
    NoCheckout,
    /// A setup started but its build never finished.
    SetupUnfinished,
    /// The checkout was built by another app version (an update landed).
    Stale { built_for: Option<String>, running: String },
    /// The record says ready, but `dist/index.html` is gone.
    DistMissing,
}

impl BundledReason {
    pub fn describe(&self) -> String {
        match self {
            Self::NoCheckout => "no self-hosted checkout yet — run repo_setup once (AUGUSTTRADING_CLONE_URL must be set)".into(),
            Self::SetupUnfinished => "the self-hosted checkout has not finished building — run repo_setup again".into(),
            Self::Stale { built_for, running } => format!(
                "the app was updated to {running}, but the checkout was built for {} — bring harness-src to {running} and run repo_setup to serve it again",
                built_for.as_deref().unwrap_or("an unknown version"),
            ),
            Self::DistMissing => "the self-hosted checkout has no built dist/ — run repo_setup again".into(),
        }
    }
}

/// Whether a recorded checkout's build may be served by `running`.
pub fn serve_decision(record: Option<&SelfHostRecord>, dist_has_index: bool, running: &str) -> Result<(), BundledReason> {
    let record = record.ok_or(BundledReason::NoCheckout)?;
    if record.phase != Phase::Ready {
        return Err(BundledReason::SetupUnfinished);
    }
    if record.built_for.as_deref() != Some(running) {
        return Err(BundledReason::Stale { built_for: record.built_for.clone(), running: running.to_owned() });
    }
    if !dist_has_index {
        return Err(BundledReason::DistMissing);
    }
    Ok(())
}

/// The `dist/` folder to serve for this data directory, or why not.
pub fn serving_dist(data_dir: &Path, running: &str) -> Result<PathBuf, BundledReason> {
    let dist = checkout_dir(data_dir).join("dist");
    serve_decision(read_record(data_dir).as_ref(), dist.join("index.html").is_file(), running)?;
    Ok(dist)
}

/// The checkout the repo tools work on, by precedence: the owner's
/// `AUGUSTTRADING_REPO`, else (installed app only) a recorded self-hosted
/// clone. Dev never falls back to the clone: the dev app shares the installed
/// app's data directory, and a dev run must not edit the installed checkout.
pub fn resolve_checkout(env_repo: Option<PathBuf>, is_dev: bool, data_dir: Option<&Path>) -> Option<PathBuf> {
    if env_repo.is_some() {
        return env_repo;
    }
    if is_dev {
        return None;
    }
    let data_dir = data_dir?;
    let root = checkout_dir(data_dir);
    let record = read_record(data_dir)?;
    (record.phase != Phase::Cloning && root.join("package.json").is_file()).then_some(root)
}

/// What is on disk where `repo_setup` would work.
#[derive(Debug, Clone, Default)]
pub struct CheckoutView {
    /// `harness-src` exists and holds at least one entry.
    pub occupied: bool,
    /// `harness-src/package.json` exists.
    pub has_manifest: bool,
    pub record: Option<SelfHostRecord>,
    /// `harness-src/dist/index.html` exists.
    pub dist_ready: bool,
}

impl CheckoutView {
    pub fn read(data_dir: &Path) -> Self {
        let root = checkout_dir(data_dir);
        Self {
            occupied: fs::read_dir(&root).map(|mut entries| entries.next().is_some()).unwrap_or(false),
            has_manifest: root.join("package.json").is_file(),
            record: read_record(data_dir),
            dist_ready: root.join("dist").join("index.html").is_file(),
        }
    }
}

/// What `repo_setup` will do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupPlan {
    /// Clone, then install and build.
    Clone,
    /// The checkout exists: install and build it.
    Build,
    /// The checkout is built for this version and served; nothing to do.
    AlreadyServing,
}

/// Decide what `repo_setup` does, or refuse with the reason the model and
/// the trader read. Pure: every input is passed in.
pub fn plan_setup(is_dev: bool, clone_url: Option<&str>, view: &CheckoutView, running: &str) -> Result<SetupPlan, String> {
    if is_dev {
        return Err("repo_setup is for the installed app; in dev point AUGUSTTRADING_REPO at your checkout".into());
    }
    let Some(url) = clone_url else {
        return Err("AUGUSTTRADING_CLONE_URL is not set on this machine — the owner must name the repository to clone".into());
    };
    validate_clone_url(url)?;
    // A record whose clone never landed (no folder) does not pin the URL: the
    // owner may correct a wrong one after a failed clone.
    if let Some(record) = view.record.as_ref().filter(|_| view.occupied) {
        if record.clone_url != url {
            return Err(format!(
                "harness-src was cloned from {} but AUGUSTTRADING_CLONE_URL now names {url} — the app will not replace a checkout; the owner removes harness-src to switch repositories",
                record.clone_url,
            ));
        }
    }
    if view.has_manifest {
        return match &view.record {
            None => Err("harness-src holds a checkout this app did not record — the owner removes it, then runs repo_setup again".into()),
            Some(record) if serve_decision(Some(record), view.dist_ready, running).is_ok() => Ok(SetupPlan::AlreadyServing),
            Some(_) => Ok(SetupPlan::Build),
        };
    }
    if view.occupied {
        return Err("harness-src exists but holds no checkout (an interrupted clone?) — the owner removes it, then runs repo_setup again".into());
    }
    Ok(SetupPlan::Clone)
}

/// The file under `dist` for an asset key such as `/assets/index-abc.js`, or
/// `None` when the key could leave `dist` (`..`, a drive prefix, a root) or
/// names no file.
pub fn asset_file(dist: &Path, key: &str) -> Option<PathBuf> {
    let rel = key.replace('\\', "/");
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return None;
    }
    let mut path = dist.to_path_buf();
    for segment in rel.split('/') {
        let mut components = Path::new(segment).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(name)), None) if !segment.contains(':') => path.push(name),
            _ => return None,
        }
    }
    path.is_file().then_some(path)
}

/// The `dist/` the window serves, shared by the asset provider and the setup
/// job. `None` serves the embedded build.
pub type ServingDist = Arc<RwLock<Option<PathBuf>>>;

/// The embedded assets, or the self-hosted checkout's `dist/` when one is set.
/// While a checkout is served it is served alone: a file it lacks falls back
/// to its own `index.html` (Tauri's lookup), never to an embedded chunk whose
/// hashes belong to another build.
pub struct SelfHostedAssets<R: Runtime> {
    bundled: Box<dyn Assets<R>>,
    serving: ServingDist,
}

impl<R: Runtime> SelfHostedAssets<R> {
    pub fn new(bundled: Box<dyn Assets<R>>, serving: ServingDist) -> Self {
        Self { bundled, serving }
    }
}

impl<R: Runtime> Assets<R> for SelfHostedAssets<R> {
    fn setup(&self, app: &App<R>) {
        self.bundled.setup(app);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let dist = self.serving.read().unwrap_or_else(|e| e.into_inner()).clone();
        match dist {
            Some(dist) => asset_file(&dist, key.as_ref()).and_then(|file| fs::read(file).ok()).map(Cow::Owned),
            None => self.bundled.get(key),
        }
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.bundled.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.bundled.csp_hashes(html_path)
    }
}

/// A placeholder that holds no asset, used only while swapping the context's
/// provider for [`SelfHostedAssets`].
pub struct NoAssets;

impl<R: Runtime> Assets<R> for NoAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

/// The public progress of the setup job (`repo-setup:progress` events, and the
/// `setup` field of `repo_info` / `repo_setup`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupProgress {
    pub running: bool,
    /// `clone` | `install` | `build` | `done`, or the step that failed.
    pub step: Option<String>,
    pub started_at: Option<u64>,
    pub finished_at: Option<u64>,
    /// Set when the job ends.
    pub ok: Option<bool>,
    pub error: Option<String>,
    /// The tail of the failing step's output.
    pub output: Option<String>,
    /// A failure is shown to the next `repo_setup` call before it may retry.
    #[serde(skip)]
    pub failure_reported: bool,
}

/// The `repo_apply` background job (typecheck in dev, build when self-hosted).
/// Same public shape as the setup job; `step` names the npm script.
#[derive(Debug, Clone, Default)]
pub struct ApplyJob {
    pub progress: SetupProgress,
    /// The finished result was already returned to a `repo_apply` call.
    pub reported: bool,
    /// The repo-write count when this job started: a write after it means
    /// the result no longer describes the files on disk.
    pub writes_at_start: u64,
    /// On success, what was applied ("typechecked; …", "built and reloaded").
    pub applied: Option<String>,
}

/// The shell's self-hosting state, managed beside `AppState`.
pub struct SelfHost {
    pub data_dir: PathBuf,
    pub serving: ServingDist,
    progress: std::sync::Mutex<SetupProgress>,
    apply: std::sync::Mutex<ApplyJob>,
    writes: std::sync::atomic::AtomicU64,
}

impl SelfHost {
    pub fn new(data_dir: PathBuf, serving: ServingDist) -> Self {
        Self {
            data_dir,
            serving,
            progress: std::sync::Mutex::new(SetupProgress::default()),
            apply: std::sync::Mutex::new(ApplyJob::default()),
            writes: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// Count one successful `repo_write`.
    pub fn note_write(&self) -> u64 {
        self.writes.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
    }

    pub fn write_count(&self) -> u64 {
        self.writes.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn apply_job(&self) -> ApplyJob {
        self.apply.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Claim the one apply slot; `Err` carries the job already running.
    pub fn try_begin_apply(&self, now: u64, script: &str) -> Result<SetupProgress, SetupProgress> {
        let mut job = self.apply.lock().unwrap_or_else(|e| e.into_inner());
        if job.progress.running {
            return Err(job.progress.clone());
        }
        *job = ApplyJob {
            progress: SetupProgress { running: true, step: Some(script.to_owned()), started_at: Some(now), ..SetupProgress::default() },
            reported: false,
            writes_at_start: self.write_count(),
            applied: None,
        };
        Ok(job.progress.clone())
    }

    pub fn mark_apply_reported(&self) {
        self.apply.lock().unwrap_or_else(|e| e.into_inner()).reported = true;
    }

    pub fn update_apply(&self, change: impl FnOnce(&mut ApplyJob)) -> ApplyJob {
        let mut job = self.apply.lock().unwrap_or_else(|e| e.into_inner());
        change(&mut job);
        job.clone()
    }

    pub fn progress(&self) -> SetupProgress {
        self.progress.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Claim the one setup slot. `Err` carries the job already running: the
    /// boot auto-start and a model call never run two installs into one folder.
    pub fn try_begin(&self, now: u64) -> Result<SetupProgress, SetupProgress> {
        let mut progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        if progress.running {
            return Err(progress.clone());
        }
        *progress = SetupProgress { running: true, started_at: Some(now), ..SetupProgress::default() };
        Ok(progress.clone())
    }

    /// The last job's failure, once: a caller polling `repo_setup` after the
    /// job failed reads the failure instead of silently starting it again.
    /// The call after that retries.
    pub fn take_unreported_failure(&self) -> Option<SetupProgress> {
        let mut progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        if progress.running || progress.ok != Some(false) || progress.failure_reported {
            return None;
        }
        progress.failure_reported = true;
        Some(progress.clone())
    }

    /// Apply `change` and return the new progress.
    pub fn update(&self, change: impl FnOnce(&mut SetupProgress)) -> SetupProgress {
        let mut progress = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        change(&mut progress);
        progress.clone()
    }

    /// Re-read the record and point the asset provider at the checkout's
    /// `dist/` when it may be served, else at the embedded build.
    pub fn refresh_serving(&self, running: &str) -> Result<PathBuf, BundledReason> {
        let decision = serving_dist(&self.data_dir, running);
        *self.serving.write().unwrap_or_else(|e| e.into_inner()) = decision.as_ref().ok().cloned();
        decision
    }
}

/// The last `max` characters of `text`, on a char boundary.
pub fn tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    text.chars().skip(count.saturating_sub(max)).collect::<String>().trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://github.com/owner/augustTrading.git";

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("august-selfhost-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn ready(built_for: &str) -> SelfHostRecord {
        SelfHostRecord { clone_url: URL.into(), phase: Phase::Ready, built_for: Some(built_for.into()), built_at: Some(1) }
    }

    fn view(record: Option<SelfHostRecord>, has_manifest: bool, dist_ready: bool) -> CheckoutView {
        CheckoutView { occupied: has_manifest, has_manifest, record, dist_ready }
    }

    #[test]
    fn setup_refuses_in_dev() {
        let err = plan_setup(true, Some(URL), &CheckoutView::default(), "1.0.0").unwrap_err();
        assert!(err.contains("AUGUSTTRADING_REPO"), "{err}");
    }

    #[test]
    fn setup_refuses_without_an_owner_url() {
        let err = plan_setup(false, None, &CheckoutView::default(), "1.0.0").unwrap_err();
        assert!(err.contains("AUGUSTTRADING_CLONE_URL is not set"), "{err}");
    }

    #[test]
    fn setup_refuses_a_url_git_could_read_as_an_option_or_a_command() {
        for url in ["--upload-pack=calc", "ext::sh -c calc", "EXT::x", "https://a b", "https://a\nb"] {
            assert!(plan_setup(false, Some(url), &CheckoutView::default(), "1.0.0").is_err(), "{url:?}");
        }
        assert!(validate_clone_url("C:\\Dev\\augustTrading").is_ok());
        assert!(validate_clone_url("git@github.com:owner/repo.git").is_ok());
    }

    #[test]
    fn setup_refuses_to_replace_a_checkout_from_another_url() {
        let err = plan_setup(false, Some("https://example.com/other.git"), &view(Some(ready("1.0.0")), true, true), "1.0.0").unwrap_err();
        assert!(err.contains("removes harness-src"), "{err}");
        // A clone that failed left no folder: a corrected URL may clone.
        let failed = SelfHostRecord { phase: Phase::Cloning, built_for: None, built_at: None, ..ready("1.0.0") };
        assert_eq!(plan_setup(false, Some("https://example.com/other.git"), &view(Some(failed), false, false), "1.0.0"), Ok(SetupPlan::Clone));
    }

    #[test]
    fn setup_refuses_an_unrecorded_checkout_and_a_half_cloned_folder() {
        let err = plan_setup(false, Some(URL), &view(None, true, true), "1.0.0").unwrap_err();
        assert!(err.contains("did not record"), "{err}");
        let occupied = CheckoutView { occupied: true, ..CheckoutView::default() };
        let err = plan_setup(false, Some(URL), &occupied, "1.0.0").unwrap_err();
        assert!(err.contains("holds no checkout"), "{err}");
    }

    #[test]
    fn setup_plans_clone_build_or_nothing() {
        assert_eq!(plan_setup(false, Some(URL), &CheckoutView::default(), "1.0.0"), Ok(SetupPlan::Clone));
        assert_eq!(plan_setup(false, Some(URL), &view(Some(ready("1.0.0")), true, true), "1.0.0"), Ok(SetupPlan::AlreadyServing));
        // An update landed: rebuild for the running version.
        assert_eq!(plan_setup(false, Some(URL), &view(Some(ready("1.0.0")), true, true), "1.1.0"), Ok(SetupPlan::Build));
        // A build that failed, or a clone recorded as in flight that completed.
        for phase in [Phase::Cloned, Phase::Cloning] {
            let record = SelfHostRecord { phase, built_for: None, built_at: None, ..ready("1.0.0") };
            assert_eq!(plan_setup(false, Some(URL), &view(Some(record), true, false), "1.0.0"), Ok(SetupPlan::Build));
        }
    }

    #[test]
    fn a_checkout_is_served_only_when_ready_for_this_version() {
        assert_eq!(serve_decision(None, true, "1.0.0"), Err(BundledReason::NoCheckout));
        let cloned = SelfHostRecord { phase: Phase::Cloned, ..ready("1.0.0") };
        assert_eq!(serve_decision(Some(&cloned), true, "1.0.0"), Err(BundledReason::SetupUnfinished));
        assert_eq!(
            serve_decision(Some(&ready("1.0.0")), true, "1.1.0"),
            Err(BundledReason::Stale { built_for: Some("1.0.0".into()), running: "1.1.0".into() })
        );
        assert_eq!(serve_decision(Some(&ready("1.0.0")), false, "1.0.0"), Err(BundledReason::DistMissing));
        assert_eq!(serve_decision(Some(&ready("1.0.0")), true, "1.0.0"), Ok(()));
        assert!(BundledReason::Stale { built_for: Some("1.0.0".into()), running: "1.1.0".into() }.describe().contains("updated to 1.1.0"));
    }

    #[test]
    fn the_record_round_trips_and_a_malformed_one_reads_as_absent() {
        let dir = scratch("record");
        assert_eq!(read_record(&dir), None);
        write_record(&dir, &ready("1.2.3")).unwrap();
        assert_eq!(read_record(&dir), Some(ready("1.2.3")));
        let text = fs::read_to_string(state_path(&dir)).unwrap();
        assert!(text.contains("\"cloneUrl\"") && text.contains("\"builtFor\"") && text.contains("\"ready\""), "{text}");
        fs::write(state_path(&dir), "{not json").unwrap();
        assert_eq!(read_record(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn serving_dist_and_checkout_resolution_follow_the_record() {
        let dir = scratch("resolve");
        let root = checkout_dir(&dir);
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::write(root.join("package.json"), "{}").unwrap();
        fs::write(root.join("dist").join("index.html"), "<html></html>").unwrap();

        // Files alone are not enough: nothing is recorded yet.
        assert_eq!(serving_dist(&dir, "1.0.0"), Err(BundledReason::NoCheckout));
        assert_eq!(resolve_checkout(None, false, Some(&dir)), None);

        write_record(&dir, &ready("1.0.0")).unwrap();
        assert_eq!(serving_dist(&dir, "1.0.0"), Ok(root.join("dist")));
        assert_eq!(resolve_checkout(None, false, Some(&dir)), Some(root.clone()));
        // A stale build is not served, but the repo tools still find the clone.
        assert!(matches!(serving_dist(&dir, "2.0.0"), Err(BundledReason::Stale { .. })));
        assert_eq!(resolve_checkout(None, false, Some(&dir)), Some(root.clone()));
        // Dev never falls back to the installed clone; the env path wins.
        assert_eq!(resolve_checkout(None, true, Some(&dir)), None);
        let env = PathBuf::from("C:/owner/checkout");
        assert_eq!(resolve_checkout(Some(env.clone()), false, Some(&dir)), Some(env));
        // A clone recorded as in flight is not a checkout yet.
        write_record(&dir, &SelfHostRecord { phase: Phase::Cloning, built_for: None, built_at: None, ..ready("1.0.0") }).unwrap();
        assert_eq!(resolve_checkout(None, false, Some(&dir)), None);

        let seen = CheckoutView::read(&dir);
        assert!(seen.occupied && seen.has_manifest && seen.dist_ready);
        assert!(!CheckoutView::read(&dir.join("missing")).occupied);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn asset_keys_cannot_leave_dist() {
        let dir = scratch("assets");
        let dist = dir.join("dist");
        fs::create_dir_all(dist.join("assets")).unwrap();
        fs::write(dist.join("index.html"), "<html></html>").unwrap();
        fs::write(dist.join("assets").join("app.js"), "x").unwrap();
        fs::write(dir.join("secret.txt"), "s").unwrap();

        assert_eq!(asset_file(&dist, "/index.html"), Some(dist.join("index.html")));
        assert_eq!(asset_file(&dist, "/assets/app.js"), Some(dist.join("assets").join("app.js")));
        assert_eq!(asset_file(&dist, "\\assets\\app.js"), Some(dist.join("assets").join("app.js")));
        for key in ["/../secret.txt", "/assets/../../secret.txt", "/./index.html", "/C:/Windows/win.ini", "//server/share", "/", "", "/assets", "/missing.js"] {
            assert_eq!(asset_file(&dist, key), None, "{key:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_setup_at_a_time_and_serving_follows_the_record() {
        let dir = scratch("slot");
        let host = SelfHost::new(dir.clone(), ServingDist::default());
        assert!(host.try_begin(1).is_ok());
        let busy = host.try_begin(2).unwrap_err();
        assert!(busy.running && busy.started_at == Some(1));
        assert_eq!(host.take_unreported_failure(), None, "a running job is not a failure");
        host.update(|p| {
            p.running = false;
            p.ok = Some(false);
            p.step = Some("install".into());
        });
        // The failure is read once, then a call may retry.
        assert_eq!(host.take_unreported_failure().and_then(|p| p.step), Some("install".into()));
        assert_eq!(host.take_unreported_failure(), None);
        assert!(host.try_begin(3).is_ok());
        assert_eq!(host.take_unreported_failure(), None, "a new job clears the old failure");

        assert_eq!(host.refresh_serving("1.0.0"), Err(BundledReason::NoCheckout));
        assert_eq!(*host.serving.read().unwrap(), None);
        let dist = checkout_dir(&dir).join("dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("index.html"), "<html></html>").unwrap();
        write_record(&dir, &ready("1.0.0")).unwrap();
        assert_eq!(host.refresh_serving("1.0.0"), Ok(dist.clone()));
        assert_eq!(*host.serving.read().unwrap(), Some(dist));
        // After an update the embedded build is served again.
        assert!(host.refresh_serving("1.0.1").is_err());
        assert_eq!(*host.serving.read().unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_keeps_the_end_on_a_char_boundary() {
        assert_eq!(tail("abcdef", 3), "def");
        assert_eq!(tail("ab", 10), "ab");
        assert_eq!(tail("ééé", 2), "éé");
    }
}
