//! The desktop app: starts `august-runtime` and gives the window its commands
//! (`window.electronAPI`).
//!
//! [`AppState`] holds the shared parts: the [`Store`] in the app data folder, the
//! [`CancellationRegistry`] for chats and downloads, the [`McpHost`], and the [`AgentBridge`],
//! whose requests reach the window through a [`ChannelHost`].

mod autostart;
mod background;
mod commands;
mod repo_sandbox;
mod selfhost;
mod state;

use std::sync::Arc;

use august_runtime::agent_bridge::{AgentBridge, BridgeHost, ChannelHost};
use august_runtime::exchange::ExchangeVault;
use august_runtime::mcp::McpHost;
use august_runtime::provider::CancellationRegistry;
use august_runtime::store::Store;
use state::AppState;
use tauri::{Emitter, Manager};

/// The browser arguments of the window.
///
/// - Setting any replaces wry's own, so its `--disable-features` list is repeated here. The browser
///   keeps only the last such list, so ours are added to the same one.
/// - A hidden window must still answer the agent bridge. Browsers slow the timers of a hidden page
///   to one a minute, and these switches stop that. wry's `background_throttling` works only on
///   macOS.
/// - The autoplay switch lets an alert sound before the first click.
#[cfg(windows)]
const WEBVIEW2_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \
--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
--autoplay-policy=no-user-gesture-required";

/// The port through which the release test (`scripts/installer-smoke.cjs`) controls the window, or
/// `None`. It needs both `AUGUST_SMOKE_TEST=1` and `AUGUST_SMOKE_CDP_PORT`, so a normal start never
/// opens one. `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` does not work, because wry passes its own
/// arguments.
#[cfg(windows)]
fn smoke_devtools_port() -> Option<u16> {
    if std::env::var("AUGUST_SMOKE_TEST").ok().as_deref() != Some("1") {
        return None;
    }
    std::env::var("AUGUST_SMOKE_CDP_PORT").ok()?.trim().parse::<u16>().ok().filter(|port| *port >= 1024)
}

/// Build the main window after the app state exists, so that its first command finds it. With
/// `--background` it is built hidden, and still answers the bridge.
fn build_main_window(app: &tauri::App, launch: background::Launch) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .ok_or("tauri.conf.json defines no main window")?;
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?.visible(!launch.background);
    #[cfg(windows)]
    let builder = match smoke_devtools_port() {
        Some(port) => builder.additional_browser_args(&format!("{WEBVIEW2_BROWSER_ARGS} --remote-debugging-port={port}")),
        None => builder.additional_browser_args(WEBVIEW2_BROWSER_ARGS),
    };
    builder.build()?;
    if launch.background {
        background::ensure_tray(app.handle())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // What the window shows: the built-in pages, or the `dist/` of the checkout from `repo_setup`.
    // The address is the same, so storage and commands work alike.
    let serving = selfhost::ServingDist::default();
    let mut context: tauri::Context = tauri::generate_context!();
    let bundled = context.set_assets(Box::new(selfhost::NoAssets));
    context.set_assets(Box::new(selfhost::SelfHostedAssets::new(bundled, serving.clone())));

    let launch = background::Launch::current();

    // Only one August per Windows session, because two would share the store and overwrite
    // `agent-bridge.json`. This plugin must be first: a second start then exits before it opens
    // anything. The release test opts out (`background::Launch::single_instance`).
    let builder = tauri::Builder::default();
    let builder = if launch.single_instance() {
        builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if background::second_launch(&argv) == background::SecondLaunch::Show {
                background::show_main_window(app);
            }
        }))
    } else {
        builder
    };

    let app = builder
        // Updates (commands::update). Every download is checked against `plugins.updater.pubkey`.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::update::UpdaterState::default())
        .manage(launch)
        .manage(commands::notify::KeepRunning::default())
        // Closing the window hides it while Agent access is on, an alert or background task runs,
        // or after a `--background` start. The setting is read from `agent-bridge.json` at that
        // moment.
        .on_window_event(|window, event| {
            let tauri::WindowEvent::CloseRequested { api, .. } = event else { return };
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            let agent_access = app.state::<AppState>().agent_bridge.config().enabled;
            let launch = *app.state::<background::Launch>();
            let watching = app.state::<commands::notify::KeepRunning>().0.load(std::sync::atomic::Ordering::Relaxed);
            if background::close_action(agent_access || watching, launch) == background::CloseAction::Hide {
                match background::ensure_tray(app) {
                    Ok(()) => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    // No tray to come back from: quit rather than strand a
                    // window the trader cannot reach.
                    Err(error) => eprintln!("[tray] could not show the tray icon, quitting: {error}"),
                }
            }
        })
        .setup(move |app| {
            // Every large piece of saved data goes under `<appData>/store`.
            let data_dir = app.path().app_data_dir()?;
            // Copy the store of an old Electron version once, only when this app has none yet. The
            // old one is not changed.
            if let Some(roaming) = data_dir.parent() {
                use august_runtime::migration::{migrate_electron_user_data, MigrationOutcome};
                match migrate_electron_user_data(roaming, &data_dir.join("store")) {
                    Ok(Some(done)) => {
                        if let MigrationOutcome::Migrated { files } = done.outcome {
                            eprintln!("[store] migrated {files} file(s) from the Electron store ({})", done.folder);
                        }
                    }
                    Ok(None) => {}
                    Err((folder, error)) => {
                        eprintln!("[store] Electron store migration skipped ({folder}): {error}");
                    }
                }
            }
            let store = Store::new(data_dir.join("store"));

            // Use a checkout only when this version built it. After an update the built-in pages
            // are shown.
            let self_host = selfhost::SelfHost::new(data_dir.clone(), serving);
            if !tauri::is_dev() {
                let version = app.package_info().version.to_string();
                if let Err(reason @ selfhost::BundledReason::Stale { .. }) = self_host.refresh_serving(&version) {
                    eprintln!("[selfhost] serving the bundled build: {}", reason.describe());
                }
            }
            app.manage(self_host);

            // The bridge forwards each authenticated request to the webview
            // and correlates the answer by request id.
            let (channel_host, mut requests) = ChannelHost::new();
            let channel_host = Arc::new(channel_host);
            let host: Arc<dyn BridgeHost> = channel_host.clone();
            let exchange = ExchangeVault::new(&data_dir);
            let mut agent_bridge = AgentBridge::new(data_dir, host);
            // The MCP server and command line ship with the app. When they are there, the bridge
            // reports their real paths.
            if let Some(source) = commands::agent_bridge::agent_client_source(app.handle()) {
                agent_bridge = agent_bridge.with_client_source(source);
            }
            let agent_bridge = Arc::new(agent_bridge);

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while let Some(request) = requests.recv().await {
                    let _ = handle.emit("agent-bridge:request", &request);
                }
            });

            // Off until the trader enables Agent access; starting reads the
            // stored config and binds only when it is enabled.
            let starting = Arc::clone(&agent_bridge);
            tauri::async_runtime::spawn(async move { starting.start().await });

            app.manage(AppState {
                store,
                cancellations: CancellationRegistry::new(),
                mcp: McpHost::new(),
                agent_bridge,
                channel_host,
                exchange,
            });
            build_main_window(app, launch)?;
            commands::repo::auto_start(app.handle());
            commands::update::start_background_updater(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_get_version,
            commands::store::store_read,
            commands::store::store_write,
            commands::store::store_remove,
            commands::store::store_location,
            commands::store::store_list,
            commands::window::window_set_titlebar_overlay,
            commands::repo::repo_info,
            commands::repo::repo_list,
            commands::repo::repo_read,
            commands::repo::repo_write,
            commands::repo::repo_apply,
            commands::repo::repo_setup,
            commands::agent_bridge::agent_bridge_response,
            commands::agent_bridge::agent_bridge_status,
            commands::agent_bridge::agent_bridge_configure,
            commands::agent_bridge::agent_bridge_ready,
            commands::agent_bridge::agent_autostart_status,
            commands::agent_bridge::agent_autostart_set,
            commands::mcp_connect::agent_clients_detect,
            commands::mcp_connect::agent_client_connect,
            commands::mcp::mcp_connect,
            commands::mcp::mcp_disconnect,
            commands::mcp::mcp_list_tools,
            commands::mcp::mcp_call_tool,
            commands::mcp::mcp_status,
            commands::notify::notify_show,
            commands::notify::set_keep_running,
            commands::notify::window_in_front,
            commands::update::update_check,
            commands::update::update_download,
            commands::update::update_install,
            commands::update::update_get_status,
            commands::update::update_quit_now,
            commands::crypto::crypto_encrypt,
            commands::crypto::crypto_decrypt,
            commands::provider::provider_chat,
            commands::provider::provider_cancel,
            commands::provider::provider_discover,
            commands::cli_provider::cli_provider_detect,
            commands::local_models::local_models_pull,
            commands::local_models::local_models_cancel,
            commands::quant::quant_setup_replay,
            commands::quant::quant_resolve_signal,
            commands::quant::quant_base_rate,
            commands::quant::quant_csv_import,
            commands::quant::quant_volume_profile,
            commands::quant::quant_indicators,
            commands::quant::quant_amt_snapshot,
            commands::paper_desk::paper_desk_status,
            commands::exchange::exchange_list_connections,
            commands::exchange::exchange_save_connection,
            commands::exchange::exchange_delete_connection,
            commands::exchange::exchange_test_connection,
            commands::exchange::exchange_account_snapshot,
            commands::exchange::exchange_preview_order,
            commands::exchange::exchange_execute_order,
            commands::exchange::exchange_cancel_order,
        ])
        .build(context)
        .expect("error while building the August Trading Tauri app");

    app.run(|handle, event| {
        // The loopback listener and MCP children outlive the window unless
        // they are shut down here.
        if let tauri::RunEvent::Exit = event {
            let state = handle.state::<AppState>();
            tauri::async_runtime::block_on(async {
                state.agent_bridge.stop().await;
                state.mcp.disconnect_all().await;
            });
        }
    });
}
