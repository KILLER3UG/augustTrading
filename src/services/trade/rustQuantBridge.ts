/**
 * rustQuantBridge — the Rust quant cores behind Tauri, with the TypeScript
 * implementations as the transparent fallback.
 *
 * LAZY BY CONSTRUCTION. `@tauri-apps/api` is imported with a dynamic
 * `import()` only inside a Tauri webview, so the browser and Electron bundles
 * never load it. Outside Tauri (or when the command is not wired yet) each
 * call falls through to the TypeScript core, so every consumer sees the same
 * result either way.
 */

import { isTauriRuntime } from '../../bridge/tauriBridge';
import {
    runSetupReplay as runSetupReplayTs,
    type SetupReplayInput,
    type SetupReplayResult,
} from '../market/setupReplayCore';
import {
    parseExchangeFillsCsv as parseExchangeFillsCsvTs,
    type CsvImportResult,
} from '../tracking/csvFillImportCore';
import type { Kline } from '../../types/message';
import type { LoggedTrade } from '../../types/trade';

/** The command contract this bridge speaks (see `src-tauri/src/commands/quant.rs`). */
const QUANT_COMMANDS = {
    setupReplay: 'quant_setup_replay',
    csvImport: 'quant_csv_import',
} as const;

type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** Tauri's `invoke`, or null outside Tauri. Never throws. */
const loadInvoke = async (): Promise<InvokeFn | null> => {
    if (!isTauriRuntime()) return null;
    try {
        const core = await import('@tauri-apps/api/core');
        return core.invoke as InvokeFn;
    } catch {
        return null;
    }
};

const callRust = async <T>(command: string, args: Record<string, unknown>): Promise<T | null> => {
    const invoke = await loadInvoke();
    if (!invoke) return null;
    try {
        return await invoke<T>(command, args);
    } catch (error) {
        console.warn(`[rustQuantBridge] ${command} failed; using the TypeScript core`, error);
        return null;
    }
};

export const runSetupReplay = async (
    candles: readonly Kline[],
    input: SetupReplayInput,
): Promise<SetupReplayResult> =>
    (await callRust<SetupReplayResult>(QUANT_COMMANDS.setupReplay, { candles, input }))
    ?? runSetupReplayTs(candles, input);

export const parseExchangeFillsCsv = async (
    text: string,
    existingTradeLog: readonly LoggedTrade[] = [],
): Promise<CsvImportResult> =>
    (await callRust<CsvImportResult>(QUANT_COMMANDS.csvImport, {
        text,
        existingIds: existingTradeLog.map((trade) => trade.id),
    }))
    ?? parseExchangeFillsCsvTs(text, existingTradeLog);
