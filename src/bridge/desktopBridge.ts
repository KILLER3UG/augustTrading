/** Everything the desktop app offers the page through `window.electronAPI`. tauriBridge.ts installs it. */

import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from '../services/providers/request/types';
import type { TokenUsage } from '../utils/tokenUsage';
import type { ElectronUpdateStatus } from '../types/electron';
import type { ProviderConfig } from '../types/provider';

export interface DesktopChatResult {
    ok: boolean;
    text?: string;
    reasoning?: string;
    usage?: TokenUsage;
    toolCalls?: ChatTurnResult['toolCalls'];
    assistantMessage?: ChatMessage;
    /** In the provider's own word. */
    finishReason?: string;
    status?: number;
    code?: string;
    message?: string;
}

export interface DesktopBridge {
    isElectron?: boolean;
    providerChat?: (request: {
        config: ProviderConfig;
        messages: ChatMessage[];
        requestId?: string;
        maxTokens?: number;
        temperature?: number;
        jsonMode?: boolean;
        /** How hard the model should think. The desktop and the dev proxy need it to set the thinking budget. */
        reasoningEffort?: NonNullable<ChatRequestOptions['reasoningEffort']>;
        /** Set only when this provider supports it. */
        jsonSchema?: ChatRequestOptions['jsonSchema'];
        tools?: ChatRequestOptions['tools'];
        toolChoice?: ChatRequestOptions['toolChoice'];
        /** Fields for the thinking level, added to the request. Without them some gateways think as much as they like. */
        reasoningPatch?: Record<string, unknown>;
        /** Also send the answer in pieces through `onProviderChunk`. The promise still gives the whole answer. */
        stream?: boolean;
    }) => Promise<DesktopChatResult>;
    /** The pieces of an answer requested with `stream`. Returns a function that stops listening. */
    onProviderChunk?: (callback: (chunk: { requestId: string; type: 'text' | 'reasoning'; delta: string }) => void) => (() => void) | void;
    cancelProviderChat?: (requestId: string) => Promise<boolean>;
    discoverModels?: (config: {
        baseUrl: string;
        apiKey: string;
        apiFormat: ProviderConfig['apiFormat'];
    }) => Promise<{ ok: boolean; status?: number; body?: string; message?: string }>;
    // What the desktop app offers besides providers.
    platform?: string;
    setTitleBarOverlay?: (opts: { color?: string; symbolColor?: string; height?: number }) => Promise<boolean>;
    getVersion?: () => Promise<string>;
    /** A Windows notification; false where the platform has none. */
    showNotification?: (title: string, body: string, silent: boolean) => Promise<boolean>;
    /** The window is visible, not minimized, and has the keyboard. */
    isWindowInFront?: () => Promise<boolean>;
    /** While on, closing the window hides August to the tray. */
    setKeepRunning?: (on: boolean) => Promise<void>;
    checkForUpdates?: () => Promise<ElectronUpdateStatus | null>;
    downloadUpdate?: () => Promise<ElectronUpdateStatus | null>;
    installUpdate?: () => Promise<ElectronUpdateStatus | null>;
    getUpdateStatus?: () => Promise<ElectronUpdateStatus | null>;
    /** Called when the restart animation has played. */
    quitNow?: () => void;
    /** Returns a function that stops listening. */
    onUpdateStatus?: (callback: (status: ElectronUpdateStatus) => void) => (() => void) | void;
    /** For API keys, with a key kept by the operating system. */
    encryptSecret?: (plaintext: string) => Promise<string | null>;
    decryptSecret?: (payload: string) => Promise<string | null>;
    /** Lets the model read and change August's own source code. The desktop app limits what it can reach. */
    repo?: {
        info: () => Promise<{ ok: true; available: boolean; root?: string; reason?: string; serving?: string; servingReason?: string | null } | { ok: false; error: string }>;
        list: (rel?: string) => Promise<{ ok: boolean; path?: string; entries?: Array<{ path: string; dir: boolean }>; error?: string }>;
        read: (rel: string) => Promise<{ ok: boolean; path?: string; content?: string; error?: string }>;
        write: (rel: string, content: string) => Promise<{ ok: boolean; path?: string; checkpoint?: string; error?: string }>;
        apply: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; script?: string | null; output?: string | null; error?: string | null; applied?: string | null; note?: string }>;
        /** Starts in the background and returns at once. Call it again, or `info`, for its progress. */
        setup: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; root?: string; step?: string | null; note?: string; error?: string; setup?: { running: boolean; step: string | null; ok: boolean | null; error: string | null; output: string | null } }>;
    };
    /** MCP servers run in `crates/august-runtime/src/mcp.rs`. Headers and environment values never come across. */
    mcp?: {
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
    };
}

declare global {
    interface Window {
        electronAPI?: DesktopBridge;
    }
}
