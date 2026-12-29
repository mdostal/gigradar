// tauri-installer epic, tauri-bare-packaged-app story. Mirrors
// electron/main.ts's own discipline exactly: server code never runs in
// this process's own runtime — this only spawns a REAL Node process (a
// bundled sidecar binary, not the system's Node) running gigradar's
// already-built standalone server, polls it for real readiness, and only
// then creates a window pointed at it. No window exists before the
// server is confirmed ready — same as electron/main.ts, not a "loading
// screen that navigates later" pattern, to keep this story's own scope
// minimal (see structured-outline.md's elicitation notes).
use std::net::{TcpListener, TcpStream};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

mod embedded_webview;
use embedded_webview::{
    embedded_webview_close, embedded_webview_eval, embedded_webview_hide,
    embedded_webview_navigate, embedded_webview_show, EmbeddedWebviewHandle,
};

// true-embedded-browser epic, embedded-webview-cookie-extraction-macos
// story: real HttpOnly cookie reads via native WKHTTPCookieStore access
// -- genuinely macOS-only (see that module's own header comment). The
// command itself is registered on every platform (so the frontend bridge
// never has to special-case its own invoke() call by OS); non-macOS just
// throws a specific, actionable error, per that story's own acceptance
// criteria -- never a silent empty result.
#[cfg(target_os = "macos")]
mod embedded_webview_cookies;
#[cfg(target_os = "macos")]
use embedded_webview_cookies::embedded_webview_read_session;

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn embedded_webview_read_session() -> Result<serde_json::Value, String> {
    Err("gigradar embedded-webview: cookie extraction is only implemented on macOS.".to_string())
}

// true-embedded-browser epic, embedded-vision-automation-mode story: the
// vision + real-cursor automation backend, macOS-only (see that
// module's own header comment for the full design). Non-macOS gets
// specific, actionable errors for every command -- never a silent
// no-op -- same convention as embedded_webview_read_session above.
#[cfg(target_os = "macos")]
mod embedded_webview_vision;
#[cfg(target_os = "macos")]
use embedded_webview_vision::{
    embedded_vision_begin_session, embedded_vision_end_session, embedded_webview_vision_capture,
    embedded_webview_vision_click, embedded_webview_vision_type, InteractiveSessionGate,
};

#[cfg(not(target_os = "macos"))]
#[derive(Default)]
struct InteractiveSessionGate;

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn embedded_vision_begin_session() {}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn embedded_vision_end_session() {}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn embedded_webview_vision_capture() -> Result<String, String> {
    Err("gigradar embedded-webview: vision-mode automation is only implemented on macOS.".to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn embedded_webview_vision_click(_x: f64, _y: f64) -> Result<(), String> {
    Err("gigradar embedded-webview: vision-mode automation is only implemented on macOS.".to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn embedded_webview_vision_type(_text: String) -> Result<(), String> {
    Err("gigradar embedded-webview: vision-mode automation is only implemented on macOS.".to_string())
}

mod updater;
use updater::{confirm_update, get_update_channel, get_update_status, install_update, restore_update_snapshot, snooze_update, UpdateState};

/// runner-registry-and-sidecar-lifecycle epic: the spawned Node sidecar's
/// `CommandChild` handle, stashed here so the RunEvent::Exit handler
/// (bottom of `run()`) can kill it explicitly. Confirmed necessary by
/// direct code reading, not assumed: `CommandChild` has no `Drop` impl
/// that kills the underlying OS process, and this file's own prior
/// comment claiming "Tauri kills child processes on app.exit() by
/// default" does not hold -- checked against the vendored
/// tauri/tauri-plugin-shell crate sources. Confirmed live too: killing
/// the Tauri process left an orphaned sidecar still holding port 3000.
#[derive(Default)]
struct SidecarHandle(Mutex<Option<CommandChild>>);

/// Kills the sidecar if it runs: on exit, and before an update restore
/// (updater.rs), which must not replace the store under a running server.
fn stop_sidecar(app: &tauri::AppHandle) {
    let child = app.state::<SidecarHandle>().0.lock().expect("gigradar: sidecar handle mutex poisoned").take();
    if let Some(child) = child {
        if let Err(err) = child.kill() {
            log::error!("gigradar: failed to kill sidecar: {err}");
        }
    }
}

const SERVER_HOST: &str = "127.0.0.1";
/// gigradar's documented default port (docs/gmail-oauth-setup.md tells users
/// to register their Google OAuth client's redirect URI against this port)
/// -- kept as a PREFERENCE, not a hard requirement, so the app still starts
/// even when something else on the machine already holds it.
const DEFAULT_PORT: u16 = 3000;
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(300);

/// Asks the OS for a free TCP port (bind to port 0, read back what it
/// assigned, then drop the listener) rather than hardcoding one -- a
/// hardcoded 3000 collides with anything else already using that port on
/// the user's machine (a dev server, another app, etc.), which fails this
/// app's own startup outright with no workaround short of freeing the
/// port. There's a small window between dropping this listener and the
/// spawned Node server binding the same port where another process could
/// grab it first; acceptable for this app's single-user desktop context
/// (same "good enough, not adversarial" bar `wait_for_server_ready()`
/// below already assumes) rather than adding a retry loop for a
/// vanishingly rare race.
fn find_free_port() -> u16 {
    TcpListener::bind((SERVER_HOST, 0))
        .expect("gigradar: could not ask the OS for a free port")
        .local_addr()
        .expect("gigradar: could not read back the assigned port")
        .port()
}

/// True if `port` is currently free -- checked via a CONNECT attempt, never
/// a bind attempt. `TcpListener::bind()` sets `SO_REUSEADDR` on Unix (Rust
/// std's own default), which lets a second bind to an already-actively-
/// listening port SUCCEED -- live-verified on this exact machine against a
/// real always-on local service (Portunus) already bound to port 3000:
/// `TcpListener::bind(("127.0.0.1", 3000))` returned `Ok` even though
/// Portunus was actively serving that port, a false "free" positive that
/// caused `resolve_server_port()` to hand port 3000 to gigradar's own
/// sidecar while a DIFFERENT app was already answering there -- the
/// gigradar window ended up loading that other app's page instead of its
/// own server. A connect attempt has no such false positive: a live
/// listener always accepts the connection; a genuinely free port always
/// refuses it (`ECONNREFUSED`).
fn is_port_free(port: u16) -> bool {
    TcpStream::connect_timeout(
        &std::net::SocketAddr::from((std::net::Ipv4Addr::new(127, 0, 0, 1), port)),
        Duration::from_millis(200),
    )
    .is_err()
}

/// Prefers `GIGRADAR_PORT` (if set) or `DEFAULT_PORT` so a stable,
/// once-registered Gmail OAuth redirect URI (docs/gmail-oauth-setup.md)
/// keeps working across launches, but falls back to any OS-assigned free
/// port rather than refusing to start when the preferred port is already
/// held by some other local process. Returns `(port, used_fallback)`.
fn resolve_server_port() -> (u16, bool) {
    let preferred = std::env::var("GIGRADAR_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);

    if is_port_free(preferred) {
        (preferred, false)
    } else {
        (find_free_port(), true)
    }
}

/// True once a TCP connect to the server port succeeds — a simple,
/// dependency-free readiness signal (no HTTP client needed just to poll),
/// sufficient because the standalone Next.js server only starts listening
/// once it's genuinely ready to serve, same assumption
/// electron/server-ready.ts's own HTTP-probe already relied on.
fn wait_for_server_ready(port: u16) -> Result<(), String> {
    let deadline = Instant::now() + READY_TIMEOUT;
    let addr = format!("{SERVER_HOST}:{port}");
    while Instant::now() < deadline {
        if TcpStream::connect(&addr).is_ok() {
            return Ok(());
        }
        std::thread::sleep(READY_POLL_INTERVAL);
    }
    Err(format!(
        "gigradar server did not become ready at {addr} within {:?}",
        READY_TIMEOUT
    ))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(UpdateState::default())
        .manage(SidecarHandle::default())
        .manage(EmbeddedWebviewHandle::default())
        .manage(InteractiveSessionGate::default())
        .invoke_handler(tauri::generate_handler![
            get_update_channel,
            get_update_status,
            install_update,
            confirm_update,
            restore_update_snapshot,
            snooze_update,
            embedded_webview_show,
            embedded_webview_hide,
            embedded_webview_navigate,
            embedded_webview_close,
            embedded_webview_eval,
            embedded_webview_read_session,
            embedded_vision_begin_session,
            embedded_vision_end_session,
            embedded_webview_vision_capture,
            embedded_webview_vision_click,
            embedded_webview_vision_type,
        ])
        .setup(|app| {
            // real-app-diagnosability story: this plugin used to be gated
            // behind `cfg!(debug_assertions)` -- meaning the RELEASE build
            // every real user actually runs (npx tauri build, never a dev
            // build) registered NO logger at all. Every `log::info!`/
            // `log::warn!`/`log::error!` call in this file -- including the
            // sidecar's own mirrored stdout/stderr just below ("[server]
            // ...") -- silently went nowhere in production: no file, no
            // unified-log-visible output, nothing. Real, live-confirmed
            // consequence: a "Sweep now" click that failed 8 of 10 sources
            // left zero diagnosable trace anywhere once the in-app toast
            // describing WHY was dismissed. tauri-plugin-log's own default
            // targets include LogDir (a real file under this app's log
            // directory, e.g. ~/Library/Logs/<bundle-id>/) alongside Stdout
            // -- registering it unconditionally, in every build, is what
            // actually makes this app's own real behavior diagnosable after
            // the fact, not just while a human happens to be watching.
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .build(),
            )?;

            // tauri-real-auto-update story: a native tray menu, not a
            // Next.js page (see updater.rs's own header comment for why).
            // "Check for Updates" triggers a manual check; the channel
            // item's own label IS the toggle ("Update channel: Prod
            // (click to switch)") and updates in place via
            // updater::toggle_channel(); Quit exits the whole app,
            // including the bundled Node sidecar (Tauri kills child
            // processes on app.exit() by default).
            let check_updates_item =
                MenuItem::with_id(app, "check-updates", "Check for Updates", true, None::<&str>)?;
            let toggle_channel_item = MenuItem::with_id(
                app,
                "toggle-channel",
                updater::initial_menu_label(),
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &check_updates_item,
                    &toggle_channel_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_item,
                ],
            )?;

            TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("gigradar: no default window icon set").clone())
                .menu(&tray_menu)
                .tooltip("gigradar")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "check-updates" => {
                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) = updater::check_for_updates(app_handle).await {
                                log::error!("gigradar: update check failed: {err}");
                            }
                        });
                    }
                    "toggle-channel" => updater::toggle_channel(&toggle_channel_item),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            // Resolve the bundled server entrypoint's real on-disk path
            // (a Tauri "resource", staged by scripts/prepare-tauri-sidecars.sh
            // into src-tauri/resources/server/, declared in tauri.conf.json's
            // bundle.resources) before spawning the sidecar.
            let resource_dir = app
                .path()
                .resource_dir()
                .expect("gigradar: could not resolve the app's resource directory");
            let server_entry = resource_dir.join("resources/server/server.js");
            // tauri-chromium-sidecar story: PLAYWRIGHT_BROWSERS_PATH is
            // transparently respected by chromium.launch()/executablePath()
            // with ZERO code change needed in browser-session.ts (live-
            // verified this story) -- just point it at the bundled browser.
            let browsers_dir = resource_dir.join("resources/playwright-browsers");
            // runner-registry-and-sidecar-lifecycle epic: orphan self-
            // detection preload (see that file's own header comment) --
            // staged alongside server.js by scripts/prepare-tauri-sidecars.sh.
            let parent_liveness_guard = resource_dir.join("resources/server/parent-liveness-guard.cjs");

            // Prefer DEFAULT_PORT (or a GIGRADAR_PORT override), falling back
            // to any OS-assigned free port -- see resolve_server_port()'s own
            // doc comment for why. A fallback means Gmail OAuth's registered
            // redirect URI won't match this session.
            let (server_port, used_fallback) = resolve_server_port();
            if used_fallback {
                log::warn!(
                    "gigradar: preferred port is already in use by another process on this \
                     machine -- using {server_port} instead so gigradar can still start. If you \
                     use Gmail Connect, its OAuth redirect URI won't match this session; set \
                     GIGRADAR_PORT to a port you control and update your Google OAuth client's \
                     redirect URI to match (see docs/gmail-oauth-setup.md)."
                );
            }

            let sidecar = app
                .shell()
                .sidecar("node")
                .expect("gigradar: bundled node sidecar not found — did scripts/prepare-tauri-sidecars.sh run?")
                .args([server_entry.to_string_lossy().to_string()])
                .env(
                    "NODE_OPTIONS",
                    format!("--experimental-sqlite --require {}", parent_liveness_guard.to_string_lossy()),
                )
                .env("GIGRADAR_PARENT_PID", std::process::id().to_string())
                .env("PLAYWRIGHT_BROWSERS_PATH", browsers_dir.to_string_lossy().to_string())
                .env("PORT", server_port.to_string());

            let (mut rx, child) = sidecar
                .spawn()
                .expect("gigradar: failed to spawn the bundled node sidecar");
            *app.state::<SidecarHandle>().0.lock().expect("gigradar: sidecar handle mutex poisoned") = Some(child);

            // Mirror the spawned server's own stdout/stderr into this
            // process's log output (same "the terminal shows the server's
            // normal logs" convention electron/main.ts's own comment
            // documents) — spawned on a background thread so it never
            // blocks the readiness wait below.
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stdout(line) => {
                            log::info!("[server] {}", String::from_utf8_lossy(&line));
                        }
                        CommandEvent::Stderr(line) => {
                            log::warn!("[server] {}", String::from_utf8_lossy(&line));
                        }
                        _ => {}
                    }
                }
            });

            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                match wait_for_server_ready(server_port) {
                    Ok(()) => {
                        let url = format!("http://{SERVER_HOST}:{server_port}");
                        let mut window_builder = WebviewWindowBuilder::new(
                            &app_handle,
                            "main",
                            WebviewUrl::External(url.parse().expect("gigradar: invalid server URL")),
                        )
                        .title("")
                        .inner_size(1280.0, 860.0);

                        // header-layout-cleanup epic, remove-window-title-text
                        // story: owner's own direction, from a real
                        // screenshot -- no "gigradar" text next to the
                        // traffic-light buttons; the app's own dock/Finder
                        // icon already identifies it. An empty `.title("")`
                        // alone leaves no visible text, but `hidden_title`
                        // is the real, purpose-built macOS API for this
                        // (confirmed by reading the installed tauri
                        // 2.11.5 / tao 0.35.3 crate source: it flows
                        // through to `NSWindow.setTitleVisibility(.hidden)`,
                        // the standard way macOS apps get a clean
                        // traffic-lights-only titlebar) -- more robust
                        // than relying on an empty string alone. macOS-only:
                        // `hidden_title` isn't offered on other platforms'
                        // window builders.
                        #[cfg(target_os = "macos")]
                        {
                            window_builder = window_builder.hidden_title(true);
                        }

                        window_builder
                            .build()
                            .expect("gigradar: failed to create the main window");

                        // Launch-time update check (acceptance criteria:
                        // "checks for updates on launch and via a manual
                        // trigger") -- non-blocking, never delays the
                        // window that's already up by this point.
                        let update_check_handle = app_handle.clone();
                        // #757: after an install, the version that just started
                        // passes its health check first (or goes back).
                        tauri::async_runtime::spawn(async move {
                            if !updater::finish_update(&update_check_handle, server_port).await {
                                return;
                            }
                            if let Err(err) = updater::check_for_updates(update_check_handle).await {
                                log::error!("gigradar: launch-time update check failed: {err}");
                            }
                        });
                    }
                    Err(message) => {
                        log::error!("gigradar: {message}");
                        // A minimal, dependency-free failure surface for this
                        // story's own scope (matches electron/main.ts's fatal
                        // dialog in SPIRIT, not byte-for-byte — a native error
                        // dialog is a later-story polish item, not blocking
                        // this story's own "does the app even launch" bar).
                        eprintln!("gigradar: {message}");
                        std::process::exit(1);
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // runner-registry-and-sidecar-lifecycle epic: RunEvent::Exit
            // fires for every Tauri-originated shutdown -- closing the
            // window, Cmd+Q, the tray's Quit item, and the updater's own
            // app.restart() (install_update / the grace-period timeout in
            // updater.rs) all funnel through here. Killing the sidecar
            // during an app.restart()'s own teardown is correct, not a
            // conflict: the freshly-relaunched process spawns its own new
            // sidecar on its own startup.
            //
            // What this does NOT cover: an external SIGKILL/force-quit
            // sent directly to this OS process never reaches Tauri's own
            // event loop at all, so RunEvent::Exit never fires -- that
            // case is handled independently, on the CHILD side, by the
            // sidecar's own parent-liveness self-check (see
            // GIGRADAR_PARENT_PID in the sidecar's env below and the
            // server bootstrap's own poll).
            if let RunEvent::Exit = event {
                stop_sidecar(app_handle);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact regression this module hit against a real always-on local
    /// service (see `is_port_free()`'s own doc comment): a port with a
    /// genuine, active listener must be reported as NOT free. Uses a real
    /// `TcpListener` bound in this test (not a live third-party service) so
    /// the test is self-contained, but exercises the identical connect-vs-
    /// bind distinction that caused the real bug.
    #[test]
    fn is_port_free_reports_false_for_an_actively_listening_port() {
        let listener = TcpListener::bind((SERVER_HOST, 0)).expect("bind a test listener");
        let port = listener.local_addr().expect("read back the bound port").port();

        assert!(
            !is_port_free(port),
            "a port with a real, active listener must never be reported as free"
        );

        drop(listener);
    }

    #[test]
    fn is_port_free_reports_true_for_a_genuinely_unused_port() {
        // Bind-then-drop to obtain a port the OS just handed out (so it's
        // very unlikely to collide with anything else on this machine),
        // then immediately release it -- nothing is listening there anymore.
        let port = find_free_port();
        assert!(is_port_free(port), "a port with no listener must be reported as free");
    }
}
