//! The Tauri v2 shell: embeds `august-runtime` in-process and exposes the same
//! `window.electronAPI` surface the Electron preload used to provide.
//!
//! One shared [`AppState`] is managed here: the file [`Store`] rooted in the
//! app data directory, the [`CancellationRegistry`] for provider chats and
//! local-model pulls, the [`McpHost`] owning outbound MCP sessions, and the
//! [`AgentBridge`] whose desk side is a [`ChannelHost`] forwarding requests to
//! the webview as `agent-bridge:request` events.

mod commands;
mod state;

use std::sync::Arc;

use august_runtime::agent_bridge::{AgentBridge, BridgeHost, ChannelHost};
use august_runtime::mcp::McpHost;
use august_runtime::provider::CancellationRegistry;
use august_runtime::store::Store;
use state::AppState;
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            // `<appData>/store` is the Tauri counterpart of Electron's
            // `<userData>/store`; every big store lands under it.
            let data_dir = app.path().app_data_dir()?;
            let store = Store::new(data_dir.join("store"));

            // The bridge forwards each authenticated request to the webview
            // and correlates the answer by request id.
            let (channel_host, mut requests) = ChannelHost::new();
            let channel_host = Arc::new(channel_host);
            let host: Arc<dyn BridgeHost> = channel_host.clone();
            let agent_bridge = Arc::new(AgentBridge::new(data_dir, host));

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
        ])
        .build(tauri::generate_context!())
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
