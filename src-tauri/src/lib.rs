//! The Tauri v2 shell: embeds `august-runtime` in-process and exposes the same
//! `window.electronAPI` surface the Electron preload used to provide.
//!
//! One shared [`AppState`] is managed here: the file [`Store`] rooted in the
//! app data directory, the [`CancellationRegistry`] for provider chats and
//! local-model pulls, the [`McpHost`] owning outbound MCP sessions, and the
//! [`AgentBridge`] whose desk side is a [`ChannelHost`] forwarding requests to
//! the webview as `agent-bridge:request` events.

mod commands;
mod repo_sandbox;
mod selfhost;
mod state;

use std::sync::Arc;

use august_runtime::agent_bridge::{AgentBridge, BridgeHost, ChannelHost};
use august_runtime::mcp::McpHost;
use august_runtime::provider::CancellationRegistry;
use august_runtime::store::Store;
use state::AppState;
use tauri::{Emitter, Manager};

/// wry's own WebView2 defaults, kept whenever this shell sets browser args.
#[cfg(windows)]
const WEBVIEW2_DEFAULT_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// The DevTools port the packaged-app smoke attaches to, or `None`.
///
/// Only the release smoke (`scripts/installer-smoke.cjs`) asks for one, and it
/// must set BOTH `AUGUST_SMOKE_TEST=1` and `AUGUST_SMOKE_CDP_PORT`; a normal
/// launch never opens a debugging port. wry always passes its own WebView2
/// browser arguments, so `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` cannot do this.
#[cfg(windows)]
fn smoke_devtools_port() -> Option<u16> {
    if std::env::var("AUGUST_SMOKE_TEST").ok().as_deref() != Some("1") {
        return None;
    }
    std::env::var("AUGUST_SMOKE_CDP_PORT").ok()?.trim().parse::<u16>().ok().filter(|port| *port >= 1024)
}

/// Build the main window from its config (`create: false` in tauri.conf.json),
/// after the app state is managed, so the first command it invokes finds it.
fn build_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .ok_or("tauri.conf.json defines no main window")?;
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    #[cfg(windows)]
    let builder = match smoke_devtools_port() {
        Some(port) => builder.additional_browser_args(&format!("{WEBVIEW2_DEFAULT_ARGS} --remote-debugging-port={port}")),
        None => builder,
    };
    builder.build()?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The window's assets: the embedded build, or the self-hosted checkout's
    // `dist/` once `repo_setup` has built it for this version (selfhost.rs).
    // Same origin either way, so IPC, the CSP and webview storage are shared.
    let serving = selfhost::ServingDist::default();
    let mut context: tauri::Context = tauri::generate_context!();
    let bundled = context.set_assets(Box::new(selfhost::NoAssets));
    context.set_assets(Box::new(selfhost::SelfHostedAssets::new(bundled, serving.clone())));

    let app = tauri::Builder::default()
        // Verified auto-update (commands::update): the plugin checks the
        // release feed and verifies every download against `plugins.updater.pubkey`.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::update::UpdaterState::default())
        .setup(|app| {
            // `<appData>/store` is the Tauri counterpart of Electron's
            // `<userData>/store`; every big store lands under it.
            let data_dir = app.path().app_data_dir()?;
            // One-time, read-only copy of an Electron install's store into
            // the Tauri location. It runs only when this app has never
            // written its own store directory, and never touches Electron's.
            if let Some(roaming) = data_dir.parent() {
                // Electron renamed its product folder over the years; the
                // store lives under the name the install actually used.
                for name in ["August Trading", "August Trading Harness", "August 3.5"] {
                    let electron_store = roaming.join(name).join("store");
                    if !electron_store.is_dir() {
                        continue;
                    }
                    match august_runtime::migration::migrate_electron_store_if_empty(
                        &electron_store,
                        &data_dir.join("store"),
                    ) {
                        Ok(august_runtime::migration::MigrationOutcome::Migrated { files }) => {
                            eprintln!("[store] migrated {files} file(s) from the Electron store ({name})");
                            break;
                        }
                        Ok(august_runtime::migration::MigrationOutcome::AlreadyPresent) => break,
                        Ok(august_runtime::migration::MigrationOutcome::SourceEmpty) => continue,
                        Err(error) => {
                            eprintln!("[store] Electron store migration skipped: {error}");
                            break;
                        }
                    }
                }
            }
            let store = Store::new(data_dir.join("store"));

            // Serve a self-hosted checkout only when its record says it was
            // built by THIS version; after an update the bundle is served.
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
            let mut agent_bridge = AgentBridge::new(data_dir, host);
            // The MCP server and CLI ship as bundle resources; when present,
            // the bridge reports their real paths to the renderer.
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
            });
            build_main_window(app)?;
            commands::repo::auto_start(app.handle());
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
            commands::mcp::mcp_connect,
            commands::mcp::mcp_disconnect,
            commands::mcp::mcp_list_tools,
            commands::mcp::mcp_call_tool,
            commands::mcp::mcp_status,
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
            commands::local_models::local_models_pull,
            commands::local_models::local_models_cancel,
            commands::quant::quant_setup_replay,
            commands::quant::quant_resolve_signal,
            commands::quant::quant_base_rate,
            commands::quant::quant_csv_import,
            commands::quant::quant_volume_profile,
            commands::quant::quant_indicators,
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
