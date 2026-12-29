// tauri-real-auto-update story. Two responsibilities:
//   1. The dev/prod channel preference -- a small sibling file next to
//      gigradar's own data dir (src/lib/store/path.ts's getDefaultDataDir()
//      on the Node side), NOT inside config.json (that's user Config, this
//      is installer-level state -- see this story's own design_decisions).
//      Only the macOS/POSIX + XDG_DATA_HOME branch of path.ts's resolution
//      is mirrored here, matching this epic's macOS-only scope (see
//      scripts/prepare-tauri-sidecars.sh's own scope note) -- add the
//      Windows LOCALAPPDATA branch here too if/when this epic goes
//      cross-platform.
//   2. Building the right update-manifest endpoint for the stored channel
//      and running an update check/install.
//
// Endpoint design (not something Tauri or GitHub Releases hands you for
// free): the PROD endpoint uses GitHub's own "/releases/latest/download/"
// alias, which only resolves non-prerelease tags -- exactly prod's tag
// convention (plain vX.Y.Z, never marked prerelease). Dev-channel tags
// (vX.Y.Z-dev.N) ARE marked prerelease (see tauri-release.yml), so
// GitHub's "/latest" alias never finds them -- there is no GitHub-native
// equivalent for "latest prerelease". The dev endpoint instead points at a
// `latest.json` kept current on a dedicated `dev-manifest` git branch
// (tauri-release.yml pushes to it on every dev-channel publish) served via
// raw.githubusercontent.com -- a plain file the CI workflow overwrites,
// not a moving GitHub Release/tag. The actual signed update bundle the
// manifest points at is still a normal, permanent GitHub Release asset;
// only the "which version is current" pointer needs to be overwritable.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::MenuItem;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_updater::{Update, UpdaterExt};

/// tauri-update-notification epic: how long a downloaded-and-verified
/// update sits waiting for either an explicit "Restart now" or this
/// timeout before it installs and restarts on its own -- preserves "the
/// ability to auto update" (nothing to click to GET the update) while
/// still giving a real window to notice before a restart happens
/// (owner-confirmed via design-discussion.md's AskUserQuestion gate).
const GRACE_PERIOD: Duration = Duration::from_secs(30 * 60);
/// How much extra time "Snooze 1h" buys, from the moment it's clicked.
const SNOOZE_EXTENSION: Duration = Duration::from_secs(60 * 60);
/// How often the grace-period watcher thread wakes to re-check the
/// deadline -- coarse on purpose (this is a "did 30 minutes pass" check,
/// not a countdown timer; the frontend's own 1s UI tick is separate and
/// unrelated to this).
const GRACE_PERIOD_POLL_INTERVAL: Duration = Duration::from_secs(15);

const APP_DIR_NAME: &str = "gigradar";
const CHANNEL_FILE_NAME: &str = "update-channel.json";

const PROD_ENDPOINT: &str = "https://github.com/mdostal/gigradar/releases/latest/download/latest.json";
const DEV_ENDPOINT: &str =
    "https://raw.githubusercontent.com/mdostal/gigradar/dev-manifest/latest.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Dev,
    Prod,
}

impl Channel {
    fn toggled(self) -> Self {
        match self {
            Channel::Dev => Channel::Prod,
            Channel::Prod => Channel::Dev,
        }
    }

    fn endpoint(self) -> &'static str {
        match self {
            Channel::Dev => DEV_ENDPOINT,
            Channel::Prod => PROD_ENDPOINT,
        }
    }

    fn menu_label(self) -> String {
        format!("Update channel: {} (click to switch)", match self {
            Channel::Dev => "Dev",
            Channel::Prod => "Prod",
        })
    }
}

#[derive(Serialize, Deserialize)]
struct ChannelFile {
    channel: Channel,
}

/// Mirrors src/lib/store/path.ts's getDefaultDataDir() POSIX branch:
/// `$XDG_DATA_HOME/gigradar` if set, else `~/.local/share/gigradar`. The
/// channel file lives directly in that directory, a sibling of gigs.db.
fn data_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join(APP_DIR_NAME);
        }
    }
    let home = std::env::var("HOME").expect("gigradar: $HOME is not set");
    PathBuf::from(home).join(".local").join("share").join(APP_DIR_NAME)
}

fn channel_file_path() -> PathBuf {
    data_dir().join(CHANNEL_FILE_NAME)
}

/// Missing/corrupt file => Prod -- the safer default (see this story's own
/// design_decisions: "the safer default for anyone who installs this who
/// isn't the owner actively testing").
pub fn read_channel() -> Channel {
    let path = channel_file_path();
    let Ok(raw) = fs::read_to_string(&path) else {
        return Channel::Prod;
    };
    serde_json::from_str::<ChannelFile>(&raw)
        .map(|f| f.channel)
        .unwrap_or(Channel::Prod)
}

fn write_channel(channel: Channel) -> std::io::Result<()> {
    let path = channel_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let contents = serde_json::to_string_pretty(&ChannelFile { channel }).expect("serialize ChannelFile");
    fs::write(path, contents)
}

/// tauri-update-notification epic: the update lifecycle surfaced to the
/// webview via a `gigradar://update-status` event (see `set_status()`
/// below), and readable on demand via the `get_update_status` command for
/// a listener that attaches AFTER a transition already happened (a late
/// page load/navigation must not miss an already-ready update). Internally
/// tagged (`tag = "status"`) so the JS side gets a plain
/// `{status: "Available", version: "..."}`-shaped object, no separate
/// discriminant field to cross-reference.
///
/// `deadline_ms` (ReadyToInstall only) is epoch milliseconds, not an ISO
/// string -- `new Date(deadline_ms)` on the JS side is simpler than adding
/// a date-formatting crate here for one field.
///
/// #757 adds the states of the service updater's path: a breaking plan
/// that waits for confirm_update, an install that waits for running work,
/// one that did not happen, and a new version that failed its health check
/// with no old bundle to go back to (restore_update_snapshot).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status")]
pub enum UpdateStatus {
    Checking,
    Available { version: String },
    Downloading,
    ReadyToInstall { version: String, deadline_ms: u64 },
    NeedsConfirmation { version: String, summary: String, reasons: Vec<String> },
    Waiting { version: String, message: String },
    Failed { version: String, message: String },
    HealthFailed { version: String, problems: Vec<String>, snapshot_id: String },
    UpToDate,
    Error { message: String },
}

fn epoch_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A verified, downloaded-but-not-yet-installed update, plus the deadline
/// its grace period expires at. Holding the already-downloaded `bytes`
/// here (not re-fetched) is what makes `install_update`/the grace-period
/// timeout instant -- no second network round trip.
struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
    deadline: SystemTime,
    /// The plan is breaking: nothing installs until `confirmed` (#757).
    needs_confirmation: bool,
    confirmed: bool,
}

/// Managed Tauri state (`app.manage(UpdateState::default())`, see lib.rs).
/// `current` is the single source of truth `get_update_status` reads and
/// `set_status()` writes -- kept in lockstep with the last-emitted event
/// so a late listener and a fresh `invoke()` never disagree.
#[derive(Default)]
pub struct UpdateState {
    current: Mutex<UpdateStatus>,
    pending: Mutex<Option<PendingUpdate>>,
    /// Set while install_pending() runs, so the grace-period watcher and a
    /// click never prepare the same update twice.
    installing: AtomicBool,
}

impl Default for UpdateStatus {
    fn default() -> Self {
        UpdateStatus::Checking
    }
}

/// The one place `UpdateState.current` is written AND the event is
/// emitted -- so "what get_update_status returns" and "what the last
/// gigradar://update-status event said" can never drift apart (see
/// UpdateState's own doc comment).
fn set_status(app: &AppHandle, status: UpdateStatus) {
    *app.state::<UpdateState>().current.lock().expect("gigradar: update state mutex poisoned") = status.clone();
    if let Err(err) = app.emit("gigradar://update-status", status) {
        log::error!("gigradar: failed to emit update-status event: {err}");
    }
}

// --- #757: the service updater's checks, through the bundled Node ---------
//
// src/lib/update/desktop-cli.ts, bundled by scripts/prepare-tauri-sidecars.sh
// to resources/server/desktop-update.mjs, reads the signed release feed,
// plans the update with planUpdate(), waits for running work (busy.ts),
// takes and checks the snapshot, and runs the health check after the
// restart. Tauri's own bundle signature check stays as it was: this only
// decides whether a verified bundle may be installed.

const UPDATE_HELPER: &str = "resources/server/desktop-update.mjs";
/// How soon an install that waits for running work is tried again.
const BUSY_RETRY: Duration = Duration::from_secs(60);
/// Time for a killed sidecar to let go of the store before a restore.
const SIDECAR_STOP_WAIT: Duration = Duration::from_millis(500);
/// A copy of the running .app, kept from the install until the new
/// version passes its health check, so a failed check can go back to it.
const BUNDLES_DIR: &str = "desktop-bundles";
const PREVIOUS_BUNDLE: &str = "previous.app";
const PREVIOUS_BUNDLE_FILE: &str = "previous.json";

#[derive(Serialize, Deserialize)]
struct PreviousBundle {
    version: String,
}

#[derive(Debug, PartialEq)]
enum Plan {
    UpToDate,
    Compatible,
    Breaking { summary: String, reasons: Vec<String> },
}

/// The helper prints one JSON object; the last line that is one is its reply.
fn parse_helper_reply(stdout: &[u8]) -> Option<Value> {
    String::from_utf8_lossy(stdout)
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .find(Value::is_object)
}

fn reply_str(reply: &Value, key: &str) -> String {
    reply.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn reply_strings(reply: &Value, key: &str) -> Vec<String> {
    reply
        .get(key)
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// Anything but a plan that says "compatible" asks first.
fn plan_from_reply(reply: &Value) -> Plan {
    if reply_str(reply, "status") == "up-to-date" {
        return Plan::UpToDate;
    }
    if reply_str(reply, "kind") == "compatible" {
        return Plan::Compatible;
    }
    Plan::Breaking { summary: reply_str(reply, "summary"), reasons: reply_strings(reply, "reasons") }
}

/// Runs one step of the helper with the bundled Node and returns its reply;
/// a reply with status "error" comes back as Err with its message.
async fn run_update_helper(app: &AppHandle, command: &str, args: &[String]) -> Result<Value, String> {
    let script = app.path().resource_dir().map_err(|e| e.to_string())?.join(UPDATE_HELPER);
    let mut argv = vec![
        script.to_string_lossy().to_string(),
        command.to_string(),
        "--current".to_string(),
        app.package_info().version.to_string(),
    ];
    argv.extend(args.iter().cloned());
    let output = app
        .shell()
        .sidecar("node")
        .map_err(|e| e.to_string())?
        .args(argv)
        .env("NODE_OPTIONS", "--experimental-sqlite")
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let reply = parse_helper_reply(&output.stdout)
        .ok_or_else(|| format!("the update helper gave no answer (exit code {:?})", output.status.code()))?;
    if reply_str(&reply, "status") == "error" {
        return Err(reply_str(&reply, "message"));
    }
    Ok(reply)
}

/// The .app a binary runs from (`.../gigradar.app/Contents/MacOS/gigradar`).
fn app_bundle_of(exe: &Path) -> Option<PathBuf> {
    exe.ancestors().find(|p| p.extension() == Some(OsStr::new("app"))).map(Path::to_path_buf)
}

fn running_bundle() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    app_bundle_of(&exe).ok_or_else(|| "the app is not running from a .app bundle".to_string())
}

/// `ditto` keeps the bundle's signature, symlinks and attributes.
fn copy_bundle(from: &Path, to: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/ditto").arg(from).arg(to).status().map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("ditto exited with {status}"))
    }
}

fn bundles_dir() -> PathBuf {
    data_dir().join(BUNDLES_DIR)
}

/// Keeps a copy of the running .app. The version file is written last, so
/// a copy that was cut off is never used.
fn back_up_bundle(version: String) -> Result<(), String> {
    let bundle = running_bundle()?;
    let dir = bundles_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let previous = dir.join(PREVIOUS_BUNDLE);
    let partial = dir.join("previous.app.partial");
    let _ = fs::remove_dir_all(&partial);
    copy_bundle(&bundle, &partial)?;
    let _ = fs::remove_file(dir.join(PREVIOUS_BUNDLE_FILE));
    let _ = fs::remove_dir_all(&previous);
    fs::rename(&partial, &previous).map_err(|e| e.to_string())?;
    let record = serde_json::to_string(&PreviousBundle { version }).expect("serialize PreviousBundle");
    fs::write(dir.join(PREVIOUS_BUNDLE_FILE), record).map_err(|e| e.to_string())
}

/// The kept copy, when it is the version the update came from.
fn previous_bundle(from: &str) -> Option<PathBuf> {
    let dir = bundles_dir();
    let raw = fs::read_to_string(dir.join(PREVIOUS_BUNDLE_FILE)).ok()?;
    let record = serde_json::from_str::<PreviousBundle>(&raw).ok()?;
    let previous = dir.join(PREVIOUS_BUNDLE);
    (record.version == from && previous.is_dir()).then_some(previous)
}

fn discard_previous_bundle() {
    let dir = bundles_dir();
    if dir.exists() {
        if let Err(err) = fs::remove_dir_all(&dir) {
            log::warn!("gigradar: could not remove the kept app bundle: {err}");
        }
    }
}

/// Puts the kept .app back in place of the running one: copied beside it
/// first, so the swap itself is two renames in one folder.
fn swap_back(previous: &Path) -> Result<(), String> {
    let bundle = running_bundle()?;
    let staged = bundle.with_extension("app-rollback");
    let replaced = bundle.with_extension("app-replaced");
    let _ = fs::remove_dir_all(&staged);
    let _ = fs::remove_dir_all(&replaced);
    copy_bundle(previous, &staged)?;
    fs::rename(&bundle, &replaced).map_err(|e| e.to_string())?;
    if let Err(err) = fs::rename(&staged, &bundle) {
        let _ = fs::rename(&replaced, &bundle);
        return Err(err.to_string());
    }
    let _ = fs::remove_dir_all(&replaced);
    Ok(())
}

/// Checks the CURRENT channel's endpoint for an update. If one exists, it
/// is downloaded (verified) immediately -- "the ability to auto update"
/// needs nothing clicked to fetch the bytes -- then planned against the
/// signed release feed (#757). A compatible plan waits for either the
/// `install_update` command or the grace-period watcher's timeout; a
/// breaking one, or one the feed cannot vouch for, waits for
/// `confirm_update`. A "no update available" result is not an error --
/// emitted as UpToDate, same "nothing went wrong" status as before this
/// story, just now observable.
pub async fn check_for_updates(app: AppHandle) -> tauri_plugin_updater::Result<()> {
    let channel = read_channel();
    log::info!("gigradar: checking for updates on the {:?} channel", channel);
    set_status(&app, UpdateStatus::Checking);

    let updater = app.updater_builder().endpoints(vec![channel.endpoint().parse().expect("valid endpoint URL")])?.build()?;

    match updater.check().await? {
        Some(update) => {
            log::info!(
                "gigradar: update {} -> {} available, downloading",
                update.current_version,
                update.version
            );
            set_status(&app, UpdateStatus::Available { version: update.version.clone() });
            set_status(&app, UpdateStatus::Downloading);

            let bytes = match update
                .download(|_chunk_len, _content_len| {}, || log::info!("gigradar: update download finished"))
                .await
            {
                Ok(bytes) => bytes,
                Err(err) => {
                    log::error!("gigradar: update download failed: {err}");
                    set_status(&app, UpdateStatus::Error { message: err.to_string() });
                    return Err(err);
                }
            };

            let version = update.version.clone();
            let plan = run_update_helper(&app, "plan", &["--target".to_string(), version.clone()]).await.map(|reply| plan_from_reply(&reply));
            let (needs_confirmation, deadline, status) = match plan {
                Ok(Plan::UpToDate) => {
                    log::info!("gigradar: {version} is not a newer release, not installing it");
                    set_status(&app, UpdateStatus::UpToDate);
                    return Ok(());
                }
                Ok(Plan::Compatible) => {
                    let deadline = SystemTime::now() + GRACE_PERIOD;
                    (false, deadline, UpdateStatus::ReadyToInstall { version: version.clone(), deadline_ms: epoch_ms(deadline) })
                }
                Ok(Plan::Breaking { summary, reasons }) => {
                    (true, SystemTime::now(), UpdateStatus::NeedsConfirmation { version: version.clone(), summary, reasons })
                }
                Err(message) => {
                    log::error!("gigradar: could not plan the update to {version}: {message}");
                    set_status(&app, UpdateStatus::Failed { version, message: format!("The update could not be planned, so nothing was installed: {message}") });
                    return Ok(());
                }
            };
            *app.state::<UpdateState>().pending.lock().expect("gigradar: update state mutex poisoned") =
                Some(PendingUpdate { update, bytes, deadline, needs_confirmation, confirmed: false });
            set_status(&app, status);
            spawn_grace_period_watcher(app.clone());
        }
        None => {
            log::info!("gigradar: no update available on the {:?} channel", channel);
            set_status(&app, UpdateStatus::UpToDate);
        }
    }
    Ok(())
}

/// Polls (coarse, see GRACE_PERIOD_POLL_INTERVAL) whether the currently
/// pending update's deadline has passed, installing and restarting if so.
/// Reads the deadline FRESH from shared state on every wake -- a "Snooze
/// 1h" click extends it in place (see `snooze_update` below), and an
/// install that waits for running work moves it BUSY_RETRY ahead, which
/// this loop picks up on its next tick. A breaking update is never
/// installed from here before it is confirmed. Exits quietly (no restart)
/// once `pending` is None -- installed, dropped after a failure, or
/// replaced by a later check_for_updates() with a watcher of its own.
fn spawn_grace_period_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(GRACE_PERIOD_POLL_INTERVAL);

        let state = app.state::<UpdateState>();
        let due = {
            let guard = state.pending.lock().expect("gigradar: update state mutex poisoned");
            match &*guard {
                Some(pending) => (!pending.needs_confirmation || pending.confirmed) && SystemTime::now() >= pending.deadline,
                None => return,
            }
        };
        if !due || state.installing.load(Ordering::SeqCst) {
            continue;
        }

        log::info!("gigradar: update grace period elapsed, installing and restarting");
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = install_pending(handle).await {
                log::error!("gigradar: grace-period auto-install failed: {err}");
            }
        });
    });
}

/// Drops the pending update and says why nothing was installed.
fn fail_pending(app: &AppHandle, version: String, message: String) -> Result<(), String> {
    app.state::<UpdateState>().pending.lock().expect("gigradar: update state mutex poisoned").take();
    log::error!("gigradar: update to {version} not installed: {message}");
    set_status(app, UpdateStatus::Failed { version, message: message.clone() });
    Err(message)
}

/// Everything from "install now" to the restart: the helper's prepare step
/// (plan again, wait for running work, snapshot), a copy of the running
/// .app, then Tauri's install. Restarts on success.
async fn install_pending(app: AppHandle) -> Result<(), String> {
    let state = app.state::<UpdateState>();
    if state.installing.swap(true, Ordering::SeqCst) {
        return Err("gigradar: an update is already being installed".to_string());
    }
    let result = prepare_and_install(&app).await;
    state.installing.store(false, Ordering::SeqCst);
    result
}

async fn prepare_and_install(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<UpdateState>();
    let (version, confirmed) = {
        let guard = state.pending.lock().expect("gigradar: update state mutex poisoned");
        match &*guard {
            Some(pending) => (pending.update.version.clone(), pending.confirmed),
            None => return Err("gigradar: no update is ready to install".to_string()),
        }
    };
    let mut args = vec!["--target".to_string(), version.clone()];
    if confirmed {
        args.push("--confirm-breaking".to_string());
    }
    let reply = match run_update_helper(app, "prepare", &args).await {
        Ok(reply) => reply,
        Err(message) => return fail_pending(app, version, format!("The update could not be prepared, so nothing was installed: {message}")),
    };
    match reply_str(&reply, "status").as_str() {
        "ready" => {}
        "busy" => {
            if let Some(pending) = state.pending.lock().expect("gigradar: update state mutex poisoned").as_mut() {
                pending.deadline = SystemTime::now() + BUSY_RETRY;
            }
            set_status(app, UpdateStatus::Waiting { version, message: reply_str(&reply, "message") });
            return Ok(());
        }
        "needs-confirmation" => {
            if let Some(pending) = state.pending.lock().expect("gigradar: update state mutex poisoned").as_mut() {
                pending.needs_confirmation = true;
                pending.confirmed = false;
            }
            let plan = reply.get("plan").cloned().unwrap_or(Value::Null);
            set_status(
                app,
                UpdateStatus::NeedsConfirmation { version, summary: reply_str(&plan, "summary"), reasons: reply_strings(&plan, "reasons") },
            );
            return Ok(());
        }
        "up-to-date" => {
            state.pending.lock().expect("gigradar: update state mutex poisoned").take();
            set_status(app, UpdateStatus::UpToDate);
            return Ok(());
        }
        _ => return fail_pending(app, version, reply_str(&reply, "message")),
    }

    let Some(pending) = state.pending.lock().expect("gigradar: update state mutex poisoned").take() else {
        return Err("gigradar: no update is ready to install".to_string());
    };
    if let Err(err) = back_up_bundle(app.package_info().version.to_string()) {
        log::warn!("gigradar: could not keep a copy of this version ({err}); a failed health check will offer Restore instead of going back");
    }
    // Only the message is kept past this point, so no updater error is held across an await.
    let install_error = pending.update.install(pending.bytes).err().map(|err| err.to_string());
    if let Some(err) = install_error {
        let message = format!("Installing {version} failed, nothing was changed: {err}");
        let record = ["--status", "failed", "--to", version.as_str(), "--message", message.as_str()].map(str::to_string);
        if let Err(record_err) = run_update_helper(app, "record", &record).await {
            log::error!("gigradar: could not record the failed install: {record_err}");
        }
        discard_previous_bundle();
        set_status(app, UpdateStatus::Failed { version, message: message.clone() });
        return Err(message);
    }
    app.restart();
}

/// Runs once the server answers, before the launch-time update check:
/// after an install it runs the health check on the version that just
/// started. A failed check goes back to the kept .app and restores the
/// snapshot (then restarts); without the kept .app it offers Restore.
/// Returns false when the status it set should stay up instead of the
/// update check replacing it.
pub async fn finish_update(app: &AppHandle, port: u16) -> bool {
    let reply = match run_update_helper(app, "finish", &["--port".to_string(), port.to_string()]).await {
        Ok(reply) => reply,
        Err(message) => {
            log::error!("gigradar: the post-update health check could not run: {message}");
            return true;
        }
    };
    let from = reply_str(&reply, "from");
    let to = reply_str(&reply, "to");
    match reply_str(&reply, "status").as_str() {
        "updated" => {
            log::info!("gigradar: updated from {from} to {to}, health check passed");
            discard_previous_bundle();
            true
        }
        "not-installed" => {
            discard_previous_bundle();
            set_status(app, UpdateStatus::Failed { version: to.clone(), message: format!("{to} did not install; {from} is still running and nothing was changed.") });
            false
        }
        "unhealthy" => {
            let snapshot_id = reply_str(&reply, "snapshotId");
            let problems = reply_strings(&reply, "problems");
            log::error!("gigradar: {to} failed its health check: {}", problems.join("; "));
            match previous_bundle(&from) {
                Some(previous) => {
                    roll_back(app, &previous, &snapshot_id, &to).await;
                    app.restart();
                }
                None => {
                    set_status(app, UpdateStatus::HealthFailed { version: to, problems, snapshot_id });
                    false
                }
            }
        }
        _ => true,
    }
}

fn stop_sidecar_for_restore(app: &AppHandle) {
    crate::stop_sidecar(app);
    std::thread::sleep(SIDECAR_STOP_WAIT);
}

/// Restores the snapshot, then puts the kept .app back. The caller
/// restarts either way: into the old version, or, when a step failed, into
/// the new one with update-state.json saying what to do by hand.
async fn roll_back(app: &AppHandle, previous: &Path, snapshot_id: &str, to: &str) {
    stop_sidecar_for_restore(app);
    let args = ["--snapshot", snapshot_id, "--rollback", "--to", to].map(str::to_string);
    match run_update_helper(app, "restore", &args).await {
        Ok(reply) if reply_str(&reply, "status") == "rolled-back" => {}
        Ok(reply) => {
            // The old code is not put back over data it may not open.
            log::error!("gigradar: rollback restore failed: {}", reply_str(&reply, "message"));
            return;
        }
        Err(message) => {
            log::error!("gigradar: rollback restore failed: {message}");
            return;
        }
    }
    if let Err(err) = swap_back(previous) {
        let message = format!("The data from before {to} is back, but the previous app could not be put back ({err}). Install the previous version by hand.");
        log::error!("gigradar: {message}");
        let record = ["--status", "rollback-failed", "--to", to, "--snapshot", snapshot_id, "--message", message.as_str()].map(str::to_string);
        if let Err(record_err) = run_update_helper(app, "record", &record).await {
            log::error!("gigradar: could not record the failed rollback: {record_err}");
        }
        return;
    }
    discard_previous_bundle();
}

/// Installs the already-downloaded pending update and restarts -- the
/// "Restart now" button's command. Goes through the same prepare step as
/// the grace-period timeout, so it may instead wait for running work, ask
/// first, or report that nothing was installed. Returns an error (surfaced
/// to the frontend, not silently swallowed) if there's nothing pending,
/// e.g. a stale toast the user clicked after a grace-period auto-install
/// already happened.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    install_pending(app).await
}

/// The second click on a breaking update (#757): installs it now, with the
/// snapshot taken first.
#[tauri::command]
pub async fn confirm_update(app: AppHandle) -> Result<(), String> {
    {
        let state = app.state::<UpdateState>();
        let mut guard = state.pending.lock().expect("gigradar: update state mutex poisoned");
        let Some(pending) = guard.as_mut() else {
            return Err("gigradar: no update is waiting for confirmation".to_string());
        };
        pending.confirmed = true;
        pending.deadline = SystemTime::now();
    }
    install_pending(app).await
}

/// The Restore button after a failed health check with no old bundle to
/// go back to (#757): stops the server, puts the snapshot back and
/// restarts. The result is in update-state.json either way.
#[tauri::command]
pub async fn restore_update_snapshot(app: AppHandle, snapshot_id: String) -> Result<(), String> {
    stop_sidecar_for_restore(&app);
    match run_update_helper(&app, "restore", &["--snapshot".to_string(), snapshot_id]).await {
        Ok(reply) => log::info!("gigradar: restore: {}", reply_str(&reply, "message")),
        Err(message) => log::error!("gigradar: restore failed: {message}"),
    }
    app.restart();
}

/// Extends the pending update's grace-period deadline by SNOOZE_EXTENSION
/// from now -- the "Snooze 1h" button's command. A no-op (not an error) if
/// there's nothing pending -- same "stale toast" case as install_update
/// above, but snoozing nothing is harmless, not worth surfacing as a
/// frontend-visible error. A breaking update that is not confirmed has no
/// countdown to snooze.
#[tauri::command]
pub fn snooze_update(app: AppHandle, state: State<'_, UpdateState>) {
    let mut guard = state.pending.lock().expect("gigradar: update state mutex poisoned");
    let Some(pending) = guard.as_mut() else {
        return;
    };
    if pending.needs_confirmation && !pending.confirmed {
        return;
    }
    let new_deadline = SystemTime::now() + SNOOZE_EXTENSION;
    pending.deadline = new_deadline;
    let version = pending.update.version.clone();
    drop(guard);
    log::info!("gigradar: update snoozed until {:?}", new_deadline);
    set_status(&app, UpdateStatus::ReadyToInstall { version, deadline_ms: epoch_ms(new_deadline) });
}

/// Reads the current lifecycle status without waiting for a future event
/// -- what a freshly-mounted `UpdateNotifier` calls once on mount so a
/// late listener recovers an already-ready update instead of missing it.
#[tauri::command]
pub fn get_update_status(state: State<'_, UpdateState>) -> UpdateStatus {
    state.current.lock().expect("gigradar: update state mutex poisoned").clone()
}

/// Reads the current update channel as a lowercase string ("dev"/"prod")
/// for the Config version/channel readout (config-version-channel-readout
/// story) -- a thin wrapper so that story doesn't need its own copy of
/// read_channel()'s file-read logic.
#[tauri::command]
pub fn get_update_channel() -> String {
    match read_channel() {
        Channel::Dev => "dev".to_string(),
        Channel::Prod => "prod".to_string(),
    }
}

/// Flips the stored channel, persists it, and updates the tray menu
/// item's label in place -- called from the "toggle-channel" menu-event
/// handler in lib.rs.
pub fn toggle_channel(toggle_item: &MenuItem<tauri::Wry>) {
    let next = read_channel().toggled();
    if let Err(err) = write_channel(next) {
        log::error!("gigradar: failed to persist update channel: {err}");
        return;
    }
    if let Err(err) = toggle_item.set_text(next.menu_label()) {
        log::error!("gigradar: failed to update channel menu label: {err}");
    }
    log::info!("gigradar: update channel switched to {:?}", next);
}

pub fn initial_menu_label() -> String {
    read_channel().menu_label()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact JSON shape UpdateNotifier (frontend-update-notifier
    /// story) matches against -- internally tagged on "status", unit
    /// variants serialize to just the tag, struct variants add their
    /// fields alongside it.
    #[test]
    fn update_status_serializes_to_the_shape_the_frontend_expects() {
        assert_eq!(
            serde_json::to_string(&UpdateStatus::Checking).unwrap(),
            r#"{"status":"Checking"}"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::UpToDate).unwrap(),
            r#"{"status":"UpToDate"}"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::Available { version: "0.28.0".to_string() }).unwrap(),
            r#"{"status":"Available","version":"0.28.0"}"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::ReadyToInstall { version: "0.28.0".to_string(), deadline_ms: 1_700_000_000_000 })
                .unwrap(),
            r#"{"status":"ReadyToInstall","version":"0.28.0","deadline_ms":1700000000000}"#
        );
    }

    #[test]
    fn the_757_statuses_serialize_to_the_shape_the_frontend_expects() {
        assert_eq!(
            serde_json::to_string(&UpdateStatus::NeedsConfirmation {
                version: "0.61.0".to_string(),
                summary: "Updating to 0.61.0 is breaking.".to_string(),
                reasons: vec!["0.60.0 is a breaking release: Drops the old store.".to_string()],
            })
            .unwrap(),
            r#"{"status":"NeedsConfirmation","version":"0.61.0","summary":"Updating to 0.61.0 is breaking.","reasons":["0.60.0 is a breaking release: Drops the old store."]}"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::HealthFailed {
                version: "0.61.0".to_string(),
                problems: vec!["/api/health answers 500".to_string()],
                snapshot_id: "snap-1".to_string(),
            })
            .unwrap(),
            r#"{"status":"HealthFailed","version":"0.61.0","problems":["/api/health answers 500"],"snapshot_id":"snap-1"}"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::Waiting { version: "0.61.0".to_string(), message: "Waiting to restart: a scan is running.".to_string() })
                .unwrap(),
            r#"{"status":"Waiting","version":"0.61.0","message":"Waiting to restart: a scan is running."}"#
        );
    }

    #[test]
    fn reads_the_helpers_last_json_line_and_only_a_compatible_plan_skips_the_question() {
        let stdout = b"(node:1) ExperimentalWarning: SQLite is an experimental feature\n{\"status\":\"planned\",\"kind\":\"compatible\",\"reasons\":[]}\n";
        let reply = parse_helper_reply(stdout).expect("a reply");
        assert_eq!(plan_from_reply(&reply), Plan::Compatible);
        assert_eq!(parse_helper_reply(b"no json here\n"), None);

        let breaking = serde_json::json!({"status": "planned", "kind": "breaking", "summary": "S", "reasons": ["R"]});
        assert_eq!(plan_from_reply(&breaking), Plan::Breaking { summary: "S".to_string(), reasons: vec!["R".to_string()] });
        // A reply in a shape this side does not know asks first.
        assert_eq!(plan_from_reply(&serde_json::json!({"status": "planned"})), Plan::Breaking { summary: String::new(), reasons: vec![] });
        assert_eq!(plan_from_reply(&serde_json::json!({"status": "up-to-date"})), Plan::UpToDate);
    }

    #[test]
    fn finds_the_app_bundle_a_binary_runs_from() {
        assert_eq!(
            app_bundle_of(Path::new("/Applications/gigradar.app/Contents/MacOS/gigradar")),
            Some(PathBuf::from("/Applications/gigradar.app"))
        );
        assert_eq!(app_bundle_of(Path::new("/usr/local/bin/gigradar")), None);
    }

    /// epoch_ms() is what deadline_ms above is built from -- a real
    /// (not mocked) SystemTime round-trip, since this is the one place a
    /// unit mismatch (seconds vs. millis) would silently produce a
    /// deadline 1000x too soon or too far out.
    #[test]
    fn epoch_ms_round_trips_a_known_duration_since_unix_epoch() {
        let one_hour_after_epoch = UNIX_EPOCH + Duration::from_secs(3600);
        assert_eq!(epoch_ms(one_hour_after_epoch), 3_600_000);
    }

    #[test]
    fn epoch_ms_of_now_is_a_plausible_recent_timestamp() {
        // Sanity bound, not a mock: any real `now` is well past 2024-01-01
        // (1704067200000ms) and well before 2100-01-01 -- catches a
        // seconds/millis unit bug without pinning an exact value.
        let ms = epoch_ms(SystemTime::now());
        assert!(ms > 1_704_067_200_000, "epoch_ms(now) looks too small: {ms}");
        assert!(ms < 4_102_444_800_000, "epoch_ms(now) looks too large: {ms}");
    }
}
