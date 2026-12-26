/**
 * tauriBridge — the `window.electronAPI` surface, backed by Tauri v2.
 *
 * The renderer is shared between two shells: the browser and the Tauri desktop
 * app. This module is the desktop adapter: when the Tauri IPC internals are
 * present it installs `window.electronAPI` (the name is kept from the retired
 * Electron shell, whose preload defined the shape), so every consumer keeps
 * reading one global.
 *
 * LAZY BY CONSTRUCTION. `@tauri-apps/api` is imported with dynamic `import()`
 * inside `installTauriBridge`, so the browser bundle never loads
 * it. In a non-Tauri runtime the function resolves `false` without touching
 * the network, the window or the module graph.
 *
 * COMMAND CONTRACT. Electron channels (`app:get-version`) become Tauri command
 * names (`app_get_version`); every payload is passed as a named argument
 * object. Event channels keep their exact names. The mapping lives in
 * `TAURI_COMMANDS` / `TAURI_EVENTS` below and is the contract the Rust command
 * handlers in `src-tauri` implement.
 */

import type { ElectronUpdateStatus } from '../types/electron';
import type { TauriExchangeBridge } from './exchangeBridge';

/** The marker Tauri injects into the webview before any app script runs. */
export const TAURI_INTERNALS_KEY = '__TAURI_INTERNALS__';

/** Electron IPC channel → Tauri command name. */
export const TAURI_COMMANDS = {
    'app:get-version': 'app_get_version',
    'store:read': 'store_read',
    'store:write': 'store_write',
    'store:remove': 'store_remove',
    'store:location': 'store_location',
    'store:list': 'store_list',
    'window:set-titlebar-overlay': 'window_set_titlebar_overlay',
    'repo:info': 'repo_info',
    'repo:list': 'repo_list',
    'repo:read': 'repo_read',
    'repo:write': 'repo_write',
    'repo:apply': 'repo_apply',
    'repo:setup': 'repo_setup',
    'agent-bridge:response': 'agent_bridge_response',
    'agent-bridge:status': 'agent_bridge_status',
    'agent-bridge:configure': 'agent_bridge_configure',
    'agent-bridge:ready': 'agent_bridge_ready',
    'agent-bridge:autostart-status': 'agent_autostart_status',
    'agent-bridge:autostart-set': 'agent_autostart_set',
    'agent-bridge:clients-detect': 'agent_clients_detect',
    'agent-bridge:client-connect': 'agent_client_connect',
    'mcp:connect': 'mcp_connect',
    'mcp:disconnect': 'mcp_disconnect',
    'mcp:listTools': 'mcp_list_tools',
    'mcp:callTool': 'mcp_call_tool',
    'mcp:status': 'mcp_status',
    'notify:show': 'notify_show',
    'notify:window-in-front': 'window_in_front',
    'notify:keep-running': 'set_keep_running',
    'update:check': 'update_check',
    'update:download': 'update_download',
    'update:install': 'update_install',
    'update:get-status': 'update_get_status',
    'update:quit-now': 'update_quit_now',
    'crypto:encrypt': 'crypto_encrypt',
    'crypto:decrypt': 'crypto_decrypt',
    'provider:chat': 'provider_chat',
    'provider:cancel': 'provider_cancel',
    'provider:discover': 'provider_discover',
    'local-models:pull': 'local_models_pull',
    'local-models:cancel': 'local_models_cancel',
    'quant:setup-replay': 'quant_setup_replay',
    'quant:csv-import': 'quant_csv_import',
    'quant:resolve-signal': 'quant_resolve_signal',
    'quant:base-rate': 'quant_base_rate',
    'quant:volume-profile': 'quant_volume_profile',
    'quant:indicators': 'quant_indicators',
    'paper-desk:status': 'paper_desk_status',
} as const;

/** Electron IPC event channel → Tauri event name. Names are identical on
 *  purpose: the Rust side emits under the same string. */
export const TAURI_EVENTS = {
    'agent-bridge:request': 'agent-bridge:request',
    'local-models:progress': 'local-models:progress',
    'provider:chunk': 'provider:chunk',
    'repo-setup:progress': 'repo-setup:progress',
    'update-status': 'update-status',
} as const;

export type TauriUnsubscribe = () => void;

/** Fast Rust compute the Tauri shell may expose; absent in Electron/browser. */
export interface TauriQuantBridge {
    setupReplay: (candles: unknown, input: unknown) => Promise<unknown>;
    csvImport: (text: string) => Promise<unknown>;
    resolveSignal: (signal: unknown, coarse: unknown, drill: unknown, now: number) => Promise<unknown>;
    baseRate: (signal: unknown, candles: unknown) => Promise<unknown>;
    volumeProfile: (candles: unknown, bins?: number) => Promise<unknown>;
    indicators: (kind: string, input: unknown) => Promise<unknown>;
}

/** The paper desk card's single read (`src-tauri/src/commands/paper_desk.rs`).
 *  It reads a JSON file the quant desk writes; the app never runs Python. */
export interface TauriPaperDeskBridge {
    status: () => Promise<unknown>;
}

type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type ListenFn = <T>(event: string, handler: (event: { payload: T }) => void) => Promise<TauriUnsubscribe>;

export interface TauriStoreBridge {
    read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
    write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
    remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
    location: () => Promise<string | null>;
    list: (prefix: string) => Promise<{ ok: boolean; keys?: string[] }>;
}

/** The self-host setup job (`src-tauri/src/selfhost.rs` › `SetupProgress`). */
export interface TauriRepoSetupProgress {
    running: boolean;
    /** `clone` | `install` | `build` | `done`, or the step that failed. */
    step: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    ok: boolean | null;
    error: string | null;
    output: string | null;
}

export interface TauriRepoBridge {
    info: () => Promise<{ ok: true; available: boolean; root?: string; reason?: string; serving?: string; servingReason?: string | null; setup?: TauriRepoSetupProgress } | { ok: false; error: string }>;
    list: (rel?: string) => Promise<{ ok: boolean; path?: string; entries?: Array<{ path: string; dir: boolean }>; error?: string }>;
    read: (rel: string) => Promise<{ ok: boolean; path?: string; content?: string; error?: string }>;
    write: (rel: string, content: string) => Promise<{ ok: boolean; path?: string; checkpoint?: string; error?: string }>;
    /** Starts the background typecheck/build and returns at once; later
     *  calls report `running`, then the finished result (once). */
    apply: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; script?: string | null; output?: string | null; error?: string | null; applied?: string | null; note?: string }>;
    /** Starts the background setup and returns at once; call again to read progress. */
    setup: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; root?: string; step?: string | null; note?: string; error?: string; setup?: TauriRepoSetupProgress }>;
    onSetupProgress: (callback: (progress: TauriRepoSetupProgress) => void) => TauriUnsubscribe;
}

export interface TauriAgentBridge {
    onRequest: (callback: (request: unknown) => void) => TauriUnsubscribe;
    respond: (response: unknown) => void;
    status: () => Promise<unknown>;
    configure: (opts: { enabled?: boolean; scope?: string; rotate?: boolean }) => Promise<unknown>;
    autostartStatus: () => Promise<unknown>;
    autostartSet: (enabled: boolean) => Promise<unknown>;
    detectClients: () => Promise<unknown>;
    connectClient: (clientId: string) => Promise<unknown>;
}

export interface TauriMcpBridge {
    connect: (config: Record<string, unknown>) => Promise<{ ok: boolean; status?: Record<string, unknown>; error?: string }>;
    disconnect: (id: string) => Promise<{ ok: boolean }>;
    listTools: (id: string) => Promise<{ ok: boolean; tools?: Array<Record<string, unknown>>; error?: string }>;
    callTool: (
        serverId: string,
        toolName: string,
        args: Record<string, unknown>,
        timeoutMs?: number,
    ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
    status: () => Promise<Array<Record<string, unknown>>>;
}

export interface TauriLocalModelsBridge {
    pull: (req: { baseUrl: string; model: string; requestId: string }) => Promise<{ ok: boolean; cancelled?: boolean; message?: string }>;
    cancel: (requestId: string) => Promise<boolean>;
    onProgress: (callback: (progress: Record<string, unknown> & { requestId: string }) => void) => TauriUnsubscribe;
}

export interface TauriProviderChatRequest {
    config: unknown;
    messages: unknown[];
    requestId?: string;
    maxTokens?: number;
    temperature?: number;
    jsonMode?: boolean;
    reasoningEffort?: string;
    reasoningPatch?: Record<string, unknown>;
    jsonSchema?: { name?: string; schema: unknown };
    tools?: unknown[];
    toolChoice?: unknown;
    stream?: boolean;
}

export interface TauriProviderChatResult {
    ok: boolean;
    text?: string;
    reasoning?: string;
    usage?: unknown;
    toolCalls?: unknown;
    assistantMessage?: unknown;
    finishReason?: string;
    status?: number;
    code?: string;
    message?: string;
}

/** The complete `window.electronAPI` surface the Tauri shell provides. */
export interface TauriBridgeAdapter {
    getVersion: () => Promise<string>;
    store: TauriStoreBridge;
    isElectron: true;
    platform: string;
    setTitleBarOverlay: (opts: { color?: string; symbolColor?: string; height?: number }) => Promise<boolean>;
    repo: TauriRepoBridge;
    agentBridge: TauriAgentBridge;
    mcp: TauriMcpBridge;
    checkForUpdates: () => Promise<ElectronUpdateStatus | null>;
    downloadUpdate: () => Promise<ElectronUpdateStatus | null>;
    installUpdate: () => Promise<ElectronUpdateStatus | null>;
    quitNow: () => void;
    getUpdateStatus: () => Promise<ElectronUpdateStatus | null>;
    showNotification: (title: string, body: string, silent: boolean) => Promise<boolean>;
    isWindowInFront: () => Promise<boolean>;
    setKeepRunning: (on: boolean) => Promise<void>;
    encryptSecret: (plaintext: string) => Promise<string | null>;
    decryptSecret: (payload: string) => Promise<string | null>;
    providerChat: (request: TauriProviderChatRequest) => Promise<TauriProviderChatResult>;
    cancelProviderChat: (requestId: string) => Promise<boolean>;
    discoverModels: (config: { baseUrl: string; apiKey: string; apiFormat: string }) => Promise<{ ok: boolean; status?: number; body?: string; message?: string }>;
    localModels: TauriLocalModelsBridge;
    /** Optional fast-path compute; callers must feature-detect it. */
    quant?: TauriQuantBridge;
    /** Read-only paper desk status file reader. */
    paperDesk: TauriPaperDeskBridge;
    /** Encrypted Rust exchange vault and trader-approved order execution. */
    exchange: TauriExchangeBridge;
    onProviderChunk: (callback: (chunk: { requestId: string; type: 'text' | 'reasoning'; delta: string }) => void) => TauriUnsubscribe;
    onUpdateStatus: (callback: (status: ElectronUpdateStatus) => void) => TauriUnsubscribe;
}

/** True only inside a Tauri webview; safe in a worker or during SSR. */
export const isTauriRuntime = (): boolean =>
    typeof window !== 'undefined' && TAURI_INTERNALS_KEY in window;

/** Node-style platform string (`win32` | `darwin` | `linux`), matching
 *  Electron's `process.platform` as far as a webview user agent can tell. */
export const platformForUserAgent = (userAgent: string): string => {
    if (/Windows/i.test(userAgent)) return 'win32';
    if (/Macintosh|Mac OS X|iPhone|iPad/i.test(userAgent)) return 'darwin';
    return 'linux';
};

const detectPlatform = (): string =>
    platformForUserAgent(typeof navigator !== 'undefined' ? navigator.userAgent : '');

interface TauriApis {
    invoke: InvokeFn;
    listen: ListenFn;
    createExchangeBridge: typeof import('./exchangeBridge').createExchangeBridge;
}

/** Dynamic on purpose: this is the only reference to `@tauri-apps/api` in the
 *  renderer, and it is executed only inside a Tauri webview. */
const loadTauriApis = async (): Promise<TauriApis> => {
    const [core, event, exch] = await Promise.all([
        import('@tauri-apps/api/core'),
        import('@tauri-apps/api/event'),
        import('./exchangeBridge'),
    ]);
    return {
        invoke: core.invoke as InvokeFn,
        listen: event.listen as ListenFn,
        createExchangeBridge: exch.createExchangeBridge,
    };
};

const createAdapter = ({ invoke, listen, createExchangeBridge }: TauriApis): TauriBridgeAdapter => {
    const command = <T>(name: string, args?: Record<string, unknown>): Promise<T> => invoke<T>(name, args);

    /** Fire-and-forget, like `ipcRenderer.send`: a failure is logged, never an
     *  unhandled rejection. */
    const send = (name: string, args?: Record<string, unknown>): void => {
        void invoke(name, args).catch((error: unknown) => {
            console.error(`[tauriBridge] ${name} failed`, error);
        });
    };

    /** Synchronous unsubscribe over Tauri's async `listen`, mirroring the
     *  preload's `subscribe` helper. A listener disposed before registration
     *  completes is unregistered as soon as it exists. */
    const subscribe = <T>(event: string, callback: (payload: T) => void): TauriUnsubscribe => {
        let unlisten: TauriUnsubscribe | null = null;
        let disposed = false;
        void listen<T>(event, (eventPayload) => callback(eventPayload.payload))
            .then((fn) => {
                if (disposed) {
                    fn();
                    return;
                }
                unlisten = fn;
            })
            .catch((error: unknown) => {
                console.error(`[tauriBridge] listen ${event} failed`, error);
            });
        return () => {
            disposed = true;
            if (unlisten) {
                unlisten();
                unlisten = null;
            }
        };
    };

    return {
        getVersion: () => command<string>(TAURI_COMMANDS['app:get-version']),

        store: {
            read: (key) => command(TAURI_COMMANDS['store:read'], { key }),
            write: (key, value) => command(TAURI_COMMANDS['store:write'], { key, value }),
            remove: (key) => command(TAURI_COMMANDS['store:remove'], { key }),
            location: () => command(TAURI_COMMANDS['store:location']),
            list: (prefix) => command(TAURI_COMMANDS['store:list'], { prefix }),
        },

        isElectron: true,
        platform: detectPlatform(),
        setTitleBarOverlay: (opts) => command(TAURI_COMMANDS['window:set-titlebar-overlay'], { opts }),

        repo: {
            info: () => command(TAURI_COMMANDS['repo:info']),
            list: (rel) => command(TAURI_COMMANDS['repo:list'], { rel }),
            read: (rel) => command(TAURI_COMMANDS['repo:read'], { rel }),
            write: (rel, content) => command(TAURI_COMMANDS['repo:write'], { rel, content }),
            apply: () => command(TAURI_COMMANDS['repo:apply']),
            setup: () => command(TAURI_COMMANDS['repo:setup']),
            onSetupProgress: (callback) => subscribe(TAURI_EVENTS['repo-setup:progress'], callback),
        },

        agentBridge: {
            onRequest: (callback) => {
                let unlisten: TauriUnsubscribe | null = null;
                let disposed = false;
                void listen<unknown>(TAURI_EVENTS['agent-bridge:request'], (event) => callback(event.payload))
                    .then((fn) => {
                        if (disposed) {
                            fn();
                            return;
                        }
                        unlisten = fn;
                        // The preload announces readiness right after
                        // registering the listener; registration is async
                        // here, so ready follows it instead.
                        send(TAURI_COMMANDS['agent-bridge:ready']);
                    })
                    .catch((error: unknown) => {
                        console.error(`[tauriBridge] listen ${TAURI_EVENTS['agent-bridge:request']} failed`, error);
                    });
                return () => {
                    disposed = true;
                    if (unlisten) {
                        unlisten();
                        unlisten = null;
                    }
                };
            },
            respond: (response) => send(TAURI_COMMANDS['agent-bridge:response'], { res: response }),
            status: () => command(TAURI_COMMANDS['agent-bridge:status']),
            configure: (opts) => command(TAURI_COMMANDS['agent-bridge:configure'], { opts }),
            autostartStatus: () => command(TAURI_COMMANDS['agent-bridge:autostart-status']),
            autostartSet: (enabled) => command(TAURI_COMMANDS['agent-bridge:autostart-set'], { enabled }),
            detectClients: () => command(TAURI_COMMANDS['agent-bridge:clients-detect']),
            connectClient: (clientId) => command(TAURI_COMMANDS['agent-bridge:client-connect'], { clientId }),
        },

        mcp: {
            connect: (config) => command(TAURI_COMMANDS['mcp:connect'], { config }),
            disconnect: (id) => command(TAURI_COMMANDS['mcp:disconnect'], { id }),
            listTools: (id) => command(TAURI_COMMANDS['mcp:listTools'], { id }),
            callTool: (serverId, toolName, args, timeoutMs) =>
                command(TAURI_COMMANDS['mcp:callTool'], { serverId, toolName, args, timeoutMs }),
            status: () => command(TAURI_COMMANDS['mcp:status']),
        },

        checkForUpdates: () => command(TAURI_COMMANDS['update:check']),
        downloadUpdate: () => command(TAURI_COMMANDS['update:download']),
        installUpdate: () => command(TAURI_COMMANDS['update:install']),
        quitNow: () => send(TAURI_COMMANDS['update:quit-now']),
        getUpdateStatus: () => command(TAURI_COMMANDS['update:get-status']),

        showNotification: (title, body, silent) => command(TAURI_COMMANDS['notify:show'], { title, body, silent }),
        isWindowInFront: () => command(TAURI_COMMANDS['notify:window-in-front']),
        setKeepRunning: (on) => command(TAURI_COMMANDS['notify:keep-running'], { on }),
        encryptSecret: (plaintext) => command(TAURI_COMMANDS['crypto:encrypt'], { plaintext }),
        decryptSecret: (payload) => command(TAURI_COMMANDS['crypto:decrypt'], { payload }),

        providerChat: (request) => command(TAURI_COMMANDS['provider:chat'], { request }),
        cancelProviderChat: (requestId) => command(TAURI_COMMANDS['provider:cancel'], { requestId }),
        discoverModels: (config) => command(TAURI_COMMANDS['provider:discover'], { config }),

        localModels: {
            pull: (req) => command(TAURI_COMMANDS['local-models:pull'], { req }),
            cancel: (requestId) => command(TAURI_COMMANDS['local-models:cancel'], { requestId }),
            onProgress: (callback) => subscribe(TAURI_EVENTS['local-models:progress'], callback),
        },

        quant: {
            setupReplay: (candles, input) => command(TAURI_COMMANDS['quant:setup-replay'], { candles, input }),
            csvImport: (text) => command(TAURI_COMMANDS['quant:csv-import'], { text }),
            resolveSignal: (signal, coarse, drill, now) =>
                command(TAURI_COMMANDS['quant:resolve-signal'], { signal, coarse, drill, now }),
            baseRate: (signal, candles) => command(TAURI_COMMANDS['quant:base-rate'], { signal, candles }),
            volumeProfile: (candles, bins) => command(TAURI_COMMANDS['quant:volume-profile'], { candles, bins }),
            indicators: (kind, input) => command(TAURI_COMMANDS['quant:indicators'], { kind, input }),
        },

        paperDesk: {
            status: () => command(TAURI_COMMANDS['paper-desk:status']),
        },

        exchange: createExchangeBridge(command),

        onProviderChunk: (callback) => subscribe(TAURI_EVENTS['provider:chunk'], callback),
        onUpdateStatus: (callback) => subscribe(TAURI_EVENTS['update-status'], callback),
    };
};

let pendingInstall: Promise<boolean> | null = null;

/**
 * Install the Tauri-backed `window.electronAPI` once, before React mounts.
 *
 * Resolves `false` in a browser (no Tauri internals), in Electron (the preload
 * already owns the global) and when installation fails. Never rejects.
 */
export const installTauriBridge = (): Promise<boolean> => {
    if (!isTauriRuntime()) return Promise.resolve(false);
    if (pendingInstall) return pendingInstall;
    const existing = (window as unknown as { electronAPI?: unknown }).electronAPI;
    if (existing) return Promise.resolve(false);

    pendingInstall = loadTauriApis()
        .then((apis) => {
            (window as unknown as { electronAPI?: TauriBridgeAdapter }).electronAPI = createAdapter(apis);
            return true;
        })
        .catch((error: unknown) => {
            pendingInstall = null;
            console.error('[tauriBridge] failed to install', error);
            return false;
        });
    return pendingInstall;
};
