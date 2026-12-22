/**
 * rustQuantBridge — the Rust quant cores behind Tauri, with the TypeScript
 * implementations as the transparent fallback.
 *
 * LAZY BY CONSTRUCTION. `@tauri-apps/api` is imported with a dynamic
 * `import()` only inside a Tauri webview, so the browser and Electron bundles
 * never load it. Outside Tauri (or when the command is not wired yet) each
 * call falls through to the TypeScript core, so every consumer sees the same
 * result either way.
 *
 * A FALLBACK IS NOT SILENT. Every rejected invoke is recorded (the command and
 * its error) in one observable status: `getRustQuantFailure` reads the last
 * one and `subscribeRustQuantFailures` streams them to a diagnostics surface.
 * The TypeScript core still answers, because the app must work in a browser
 * and in dev where there is no Rust to call.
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
import {
    resolveSignal as resolveSignalTs,
    type ResolutionDraft,
    type SignalBracket,
    type SignalCandle,
} from '../signals/signalResolver';
import { baseRateFor as baseRateForTs } from '../signals/signalAccuracy';
import { buildVolumeProfile as buildVolumeProfileTs, type VolumeProfileRead } from '../market/volumeProfileCore';
import type { SignalBaseRate } from '../../types/signal';
import type { Kline } from '../../types/message';
import type { LoggedTrade } from '../../types/trade';

/** The command contract this bridge speaks (see `src-tauri/src/commands/quant.rs`). */
const QUANT_COMMANDS = {
    setupReplay: 'quant_setup_replay',
    csvImport: 'quant_csv_import',
    resolveSignal: 'quant_resolve_signal',
    baseRate: 'quant_base_rate',
    volumeProfile: 'quant_volume_profile',
    amtSnapshot: 'quant_amt_snapshot',
} as const;

type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** One failed Rust call: which command, what it said, and when. */
export interface RustQuantFailure {
    command: string;
    error: string;
    at: number;
}

export type RustQuantFailureListener = (failure: RustQuantFailure) => void;

let lastFailure: RustQuantFailure | null = null;
const failureListeners = new Set<RustQuantFailureListener>();

/** The last Rust quant call that failed and fell back, or null. */
export const getRustQuantFailure = (): RustQuantFailure | null => lastFailure;

/** Listen to failed Rust quant calls; returns the unsubscribe. */
export const subscribeRustQuantFailures = (listener: RustQuantFailureListener): (() => void) => {
    failureListeners.add(listener);
    return () => { failureListeners.delete(listener); };
};

const describeError = (error: unknown): string => {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
        return JSON.stringify(error) ?? String(error);
    } catch {
        return String(error);
    }
};

const recordRustQuantFailure = (command: string, error: unknown): void => {
    const failure: RustQuantFailure = { command, error: describeError(error), at: Date.now() };
    lastFailure = failure;
    for (const listener of failureListeners) {
        try {
            listener(failure);
        } catch {
            // A diagnostics listener never breaks the fallback.
        }
    }
};

/** Test seam: the invoke the bridge uses (`null` restores the Tauri one). */
let invokeOverride: InvokeFn | null = null;
export const __setRustQuantInvokeForTests = (invoke: InvokeFn | null): void => { invokeOverride = invoke; };

/** Test seam: forget the recorded failure and drop every listener. */
export const __resetRustQuantStatusForTests = (): void => {
    lastFailure = null;
    failureListeners.clear();
};

/** Tauri's `invoke`, or null outside Tauri. Never throws. */
const loadInvoke = async (): Promise<InvokeFn | null> => {
    if (invokeOverride) return invokeOverride;
    if (!isTauriRuntime()) return null;
    try {
        const core = await import('@tauri-apps/api/core');
        return core.invoke as InvokeFn;
    } catch {
        return null;
    }
};

type RustCall<T> = { ok: true; value: T } | { ok: false };

/**
 * One invoke, recorded on failure. `ok` is separate from the value because
 * `null` is a legitimate answer from the signal and profile commands (an
 * open signal, a degenerate window) and must not be mistaken for a failure.
 */
const callRust = async <T>(command: string, args: Record<string, unknown>): Promise<RustCall<T>> => {
    const invoke = await loadInvoke();
    if (!invoke) return { ok: false };
    try {
        return { ok: true, value: await invoke<T>(command, args) };
    } catch (error) {
        console.warn(`[rustQuantBridge] ${command} failed; using the TypeScript core`, error);
        recordRustQuantFailure(command, error);
        return { ok: false };
    }
};

/** The Rust read when it answered, else the TypeScript core. */
const withTsFallback = async <T>(command: string, args: Record<string, unknown>, ts: () => T): Promise<T> => {
    const rust = await callRust<T>(command, args);
    return rust.ok ? rust.value : ts();
};

export const runSetupReplay = async (
    candles: readonly Kline[],
    input: SetupReplayInput,
): Promise<SetupReplayResult> =>
    withTsFallback(QUANT_COMMANDS.setupReplay, { candles, input }, () => runSetupReplayTs(candles, input));

export const parseExchangeFillsCsv = async (
    text: string,
    existingTradeLog: readonly LoggedTrade[] = [],
): Promise<CsvImportResult> =>
    withTsFallback(QUANT_COMMANDS.csvImport, {
        text,
        existingIds: existingTradeLog.map((trade) => trade.id),
    }, () => parseExchangeFillsCsvTs(text, existingTradeLog));

/** `resolveSignal(signal, coarse, drill, now)`: a terminal draft, or null while open. */
export const resolveSignal = async (
    signal: SignalBracket,
    coarse: readonly SignalCandle[],
    drill: readonly SignalCandle[] = [],
    now: number = Date.now(),
): Promise<ResolutionDraft | null> =>
    withTsFallback(QUANT_COMMANDS.resolveSignal, { signal, coarse, drill, now },
        () => resolveSignalTs(signal, coarse, drill, now));

/** `baseRateFor(signal, candles)`: the same bracket at every entry on the tape. */
export const baseRateFor = async (
    signal: SignalBracket,
    candles: readonly SignalCandle[],
): Promise<SignalBaseRate | null> =>
    withTsFallback(QUANT_COMMANDS.baseRate, { signal, candles }, () => baseRateForTs(signal, candles));

/** `buildVolumeProfile(candles, { bins })`: the tool-grade profile, or null. */
export const buildVolumeProfile = async (
    candles: readonly Kline[],
    options: { bins?: number } = {},
): Promise<VolumeProfileRead | null> =>
    withTsFallback(QUANT_COMMANDS.volumeProfile, { candles, bins: options.bins },
        () => buildVolumeProfileTs(candles as Kline[], options));

/** The candles one AMT read needs, closed bars only. */
export interface AmtSnapshotInput {
    symbol: string;
    tfSetup: string;
    tfTrigger: string;
    consecutiveWins: number;
    consecutiveLosses: number;
    asofMs: number;
    candles: Record<'setup' | 'trigger' | 'four_hour' | 'btc_setup' | 'btc_trigger' | 'btc_four_hour', readonly Kline[]>;
}

export type AmtSnapshotRead = { ok: true; snapshot: unknown } | { ok: false; reason: string };

/** The AMT detector. Rust only: there is no TypeScript core to fall back to, so
 *  a missing runtime or a failed call is a reason the caller must show. */
export const runAmtSnapshot = async (input: AmtSnapshotInput): Promise<AmtSnapshotRead> => {
    const invoke = await loadInvoke();
    if (!invoke) return { ok: false, reason: 'the AMT read runs in the August desktop app only' };
    try {
        return { ok: true, snapshot: await invoke<unknown>(QUANT_COMMANDS.amtSnapshot, { input }) };
    } catch (error) {
        recordRustQuantFailure(QUANT_COMMANDS.amtSnapshot, error);
        return { ok: false, reason: describeError(error) };
    }
};
