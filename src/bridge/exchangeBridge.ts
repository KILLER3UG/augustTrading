/**
 * exchangeBridge — Tauri command bindings for the encrypted Rust exchange vault
 * and approval-gated real-order execution (`src-tauri/src/commands/exchange.rs`).
 */

import type {
    ExchangeAccountSnapshot,
    ExchangeConnectionMeta,
    RealOrderDraft,
    RealOrderPreview,
    RealOrderReceipt,
    SaveExchangeConnectionInput,
} from '../types/exchange';

export const EXCHANGE_TAURI_COMMANDS = {
    'exchange:list': 'exchange_list_connections',
    'exchange:save': 'exchange_save_connection',
    'exchange:delete': 'exchange_delete_connection',
    'exchange:test': 'exchange_test_connection',
    'exchange:snapshot': 'exchange_account_snapshot',
    'exchange:preview': 'exchange_preview_order',
    'exchange:execute': 'exchange_execute_order',
    'exchange:cancel': 'exchange_cancel_order',
} as const;

export interface TauriExchangeBridge {
    listConnections: () => Promise<{ ok: boolean; connections?: ExchangeConnectionMeta[]; error?: string }>;
    saveConnection: (input: SaveExchangeConnectionInput) => Promise<{ ok: boolean; connection?: ExchangeConnectionMeta; error?: string }>;
    deleteConnection: (connectionId: string) => Promise<{ ok: boolean; removed?: boolean; error?: string }>;
    testConnection: (connectionId: string) => Promise<{ ok: boolean; snapshot?: ExchangeAccountSnapshot; error?: string }>;
    accountSnapshot: (connectionId: string) => Promise<{ ok: boolean; snapshot?: ExchangeAccountSnapshot; error?: string }>;
    previewOrder: (draft: RealOrderDraft) => Promise<{ ok: boolean; preview?: RealOrderPreview; error?: string }>;
    executeOrder: (confirmationToken: string) => Promise<{ ok: boolean; receipt?: RealOrderReceipt; error?: string }>;
    cancelOrder: (connectionId: string, symbol: string, orderId: string) => Promise<{ ok: boolean; error?: string }>;
}

type CommandCaller = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export const createExchangeBridge = (command: CommandCaller): TauriExchangeBridge => ({
    listConnections: () => command(EXCHANGE_TAURI_COMMANDS['exchange:list']),
    saveConnection: (input) => command(EXCHANGE_TAURI_COMMANDS['exchange:save'], { input }),
    deleteConnection: (connectionId) => command(EXCHANGE_TAURI_COMMANDS['exchange:delete'], { connectionId }),
    testConnection: (connectionId) => command(EXCHANGE_TAURI_COMMANDS['exchange:test'], { connectionId }),
    accountSnapshot: (connectionId) => command(EXCHANGE_TAURI_COMMANDS['exchange:snapshot'], { connectionId }),
    previewOrder: (draft) => command(EXCHANGE_TAURI_COMMANDS['exchange:preview'], { draft }),
    executeOrder: (confirmationToken) => command(EXCHANGE_TAURI_COMMANDS['exchange:execute'], { confirmationToken }),
    cancelOrder: (connectionId, symbol, orderId) =>
        command(EXCHANGE_TAURI_COMMANDS['exchange:cancel'], { connectionId, symbol, orderId }),
});
