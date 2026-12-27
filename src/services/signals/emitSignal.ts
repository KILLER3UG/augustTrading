/**
 * Records a signal: a call the model makes on a coin, which August later grades against real prices.
 *
 * The levels are checked here and not left to the model, and a signal is saved before anything else happens to it. The
 * market check and the evidence check are only recorded next to it. They never stop a signal.
 */

import type {
    SignalDirection, SignalGateShadow, SignalGroundingShadow, SignalLevels, SignalMemoryRecipe, SignalRecord,
} from '../../types/signal';
import type { LoggedTrade } from '../../types/trade';
import { getActiveUsername } from '../../utils/activeUser';
import { parseConviction } from '../../utils/convictionScale';
import { DESK_TOOL_NAMES } from '../../utils/toolKinds';
import { getUserProfile } from '../infrastructure/dbService';
import { filterTradesBySimulationMode } from '../tracking/paperExecution';
import type { GateInput } from '../validation/GateKeeperService';
import { appendSignalEvent, readSignals, signalEndedAt } from './signalLedger';
import { normalizeCoin } from './signalMarketData';
import { signalProtectionVerdict } from './signalProtections';
import { bracketError } from './signalResolver';

/** Saved with every signal, so results can be compared between two versions of the `emit_signal` description. Raise it when
 *  that description or the meaning of a parameter changes. */
const EMIT_SIGNAL_PROMPT_VERSION = 'emit-signal-v2';

const MIN_EXPIRY_MINUTES = 15;
const MAX_EXPIRY_MINUTES = 24 * 60;
const MIN_THESIS_CHARS = 8;
const MAX_EVIDENCE = 8;

/** What the model passed to `emit_signal`, still unchecked. */
export interface EmitSignalInput {
    coin?: unknown;
    direction?: unknown;
    entry?: unknown;
    stop?: unknown;
    target?: unknown;
    expiresInMinutes?: unknown;
    thesis?: unknown;
    evidence?: unknown;
    /** What has to happen before the entry counts, in words. */
    trigger?: unknown;
    /** How sure the model is, from 1 to 4. */
    conviction?: unknown;
}

export interface EmitSignalContext {
    defaultSymbol?: string | null;
    markAtEmit?: number | null;
    formingCandle?: { time: number; open: number; high: number; low: number; close: number } | null;
    provider?: string;
    model?: string;
    user?: string;
    // The rest is saved to compare results between groups of signals.
    /** Which memory the model had read. */
    memoryRecipe?: SignalMemoryRecipe;
    skillSlug?: string;
    marketRegime?: string;
    htfAligned?: boolean;
    hadUserDrawings?: boolean;
    /** Who made the call: `desk`, or `agent:<name>` for an outside agent. */
    harness?: string;
}

export type EmitSignalOutcome =
    | { ok: true; signal: SignalRecord }
    | { ok: false; error: string };

interface ParsedSignal {
    coin: string;
    direction: SignalDirection;
    levels: SignalLevels;
    minutes: number;
    thesis: string;
    evidence: string[];
    trigger: string;
    conviction: number | null;
}

const isPresent = <T>(value: T | null | undefined): value is T => value !== undefined && value !== null;

const shorten = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 3)}…` : text;

const asPrice = (value: unknown): number | null => {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};

/** Checks the input. The error is written for the model, which reads it and tries again. */
const parseInput = (input: EmitSignalInput, defaultSymbol?: string | null): ParsedSignal | { error: string } => {
    const coin = normalizeCoin(String(input.coin ?? defaultSymbol ?? ''));
    if (!coin) return { error: 'coin is required (or open the chart on the instrument)' };
    const direction = String(input.direction ?? '').toLowerCase();
    if (direction !== 'long' && direction !== 'short') return { error: 'direction must be long or short' };
    const [entry, stop, target] = [asPrice(input.entry), asPrice(input.stop), asPrice(input.target)];
    if (entry === null || stop === null || target === null) return { error: 'entry, stop and target must be positive prices' };
    const levels = { entry, stop, target };
    const wrongOrder = bracketError(levels, direction);
    if (wrongOrder) return { error: wrongOrder };

    const minutes = Math.round(Number(input.expiresInMinutes));
    if (!Number.isFinite(minutes) || minutes < MIN_EXPIRY_MINUTES || minutes > MAX_EXPIRY_MINUTES) {
        return { error: `expiresInMinutes must be between ${MIN_EXPIRY_MINUTES} and ${MAX_EXPIRY_MINUTES}` };
    }
    const thesis = String(input.thesis ?? '').trim();
    if (thesis.length < MIN_THESIS_CHARS) return { error: 'thesis is required — one sentence on what this call rests on' };
    const evidence = (Array.isArray(input.evidence) ? input.evidence : [])
        .map(e => String(e ?? '').trim())
        .filter(Boolean)
        .slice(0, MAX_EVIDENCE)
        .map(e => shorten(e, 120));
    if (evidence.length === 0) return { error: 'evidence is required — name the readings or levels the call rests on' };
    // A wrong number is refused and not corrected, or the model would be graded on a value it did not mean.
    const conviction = isPresent(input.conviction) ? parseConviction(input.conviction) : null;
    if (conviction === null && isPresent(input.conviction)) {
        return { error: 'conviction must be an integer 1-4, rated against the rubric in the tool description' };
    }
    const trigger = shorten(String(input.trigger ?? '').replace(/\s+/g, ' ').trim(), 160);
    return { coin, direction, levels, minutes, thesis: shorten(thesis, 280), evidence, trigger, conviction };
};

const newId = (prefix: string, now: number): string => `${prefix}-${now}-${Math.random().toString(36).slice(2, 8)}`;

/** A short fingerprint (FNV-1a) of the prices the model saw. */
const fingerprint = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
};

const priceFingerprint = (coin: string, mark: number | undefined, candle: EmitSignalContext['formingCandle']): string => fingerprint([
    coin,
    mark ?? 'na',
    candle ? `${candle.time}:${candle.open}:${candle.high}:${candle.low}:${candle.close}` : 'na',
].join('|'));

/**
 * Why no signal may be given now, after a losing streak for example, or null. A refused call is recorded with its levels
 * and graded later, which shows whether these rules also block winners.
 */
const refuseIfProtected = (parsed: ParsedSignal, mark: number | undefined, user: string, now: number): string | null => {
    const { coin, direction, levels, minutes, conviction } = parsed;
    const verdict = signalProtectionVerdict(
        readSignals(user).map(row => ({
            coin: row.signal.coin,
            direction: row.signal.direction,
            outcomeR: row.resolution ? row.resolution.outcomeR : null,
            // When it ended, not when it was graded: last week's loss graded today must not pause today.
            settledAt: row.resolution ? signalEndedAt(row) : null,
        })),
        { coin, direction, now },
    );
    if (!verdict.blocked) return null;
    const id = newId('refuse', now);
    const reason = verdict.reason ?? 'signal blocked by a protection';
    const saved = appendSignalEvent({
        v: 1, type: 'refuse', at: now, id,
        refusal: {
            id, coin, direction, ...levels,
            emittedAt: now,
            expiresAt: now + minutes * 60_000,
            rule: verdict.rule ?? 'unknown',
            reason,
            ...(conviction !== null ? { conviction } : {}),
            ...(mark !== undefined ? { markAtEmit: mark } : {}),
        },
    }, user);
    if (!saved.ok) console.warn('[SignalService] refusal record not saved:', saved.error);
    return reason;
};

/** Copies the signal to the training archive, and again with the indicators at entry when the live price is known. */
const archiveSignal = async (signal: SignalRecord, user: string): Promise<void> => {
    const { trainingRecordFromSignal, upsertTrainingRecords } = await import('../learning/trainingData/trainingArchive');
    const row = { signal, status: 'open' } as const;
    await upsertTrainingRecords([trainingRecordFromSignal(row)], user);
    if (signal.markAtEmit === undefined) return;
    const { captureLiveIndicatorSnapshot } = await import('../paper/paperIndicatorSnapshot');
    const indicatorsAtEntry = await captureLiveIndicatorSnapshot({
        symbol: signal.coin,
        side: signal.direction,
        refPrice: signal.markAtEmit,
        stopLoss: signal.stop,
        asOfMs: signal.emittedAt,
    });
    if (indicatorsAtEntry) await upsertTrainingRecords([trainingRecordFromSignal(row, { indicatorsAtEntry })], user);
};

/** Hands the signal to the tracker now. If that fails, the tracker still finds it in the saved list on its next pass. */
const trackSignal = async (signal: SignalRecord, user: string): Promise<void> => {
    try {
        const { registerSignalForTracking } = await import('../tracking/trackerService');
        const registered = await registerSignalForTracking(signal, user);
        if (!registered.ok) console.warn('[Signal] tracker registration failed:', registered.error);
    } catch (err) {
        console.warn('[Signal] tracker registration failed:', err);
    }
};

export const emitSignal = (input: EmitSignalInput, context: EmitSignalContext = {}): EmitSignalOutcome => {
    const parsed = parseInput(input, context.defaultSymbol);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    const now = Date.now();
    const user = context.user ?? getActiveUsername();
    const mark = typeof context.markAtEmit === 'number' && Number.isFinite(context.markAtEmit) ? context.markAtEmit : undefined;
    const refusal = refuseIfProtected(parsed, mark, user, now);
    if (refusal) return { ok: false, error: refusal };

    const { coin, direction, levels, minutes, evidence, conviction, thesis, trigger } = parsed;
    const id = newId('sig', now);
    const signal: SignalRecord = {
        id, coin, direction, ...levels,
        emittedAt: now,
        expiresAt: now + minutes * 60_000,
        evidenceRefs: evidence,
        dataHash: priceFingerprint(coin, mark, context.formingCandle),
        ...(mark !== undefined ? { markAtEmit: mark } : {}),
        ...(conviction !== null ? { conviction } : {}),
        provider: context.provider || 'unknown',
        model: context.model || 'unknown',
        promptVersion: EMIT_SIGNAL_PROMPT_VERSION,
        ...(context.memoryRecipe ? { memoryRecipe: context.memoryRecipe } : {}),
        ...(context.skillSlug ? { skillSlug: context.skillSlug } : {}),
        ...(context.marketRegime ? { marketRegime: context.marketRegime } : {}),
        ...(typeof context.htfAligned === 'boolean' ? { htfAligned: context.htfAligned } : {}),
        ...(typeof context.hadUserDrawings === 'boolean' ? { hadUserDrawings: context.hadUserDrawings } : {}),
        ...(context.harness ? { harness: context.harness } : {}),
        source: 'signal',
        thesis,
        ...(trigger ? { trigger } : {}),
    };
    const saved = appendSignalEvent({ v: 1, type: 'emit', at: now, id, signal }, user);
    if (!saved.ok) return { ok: false, error: `signal was not saved: ${saved.error ?? 'storage refused'}` };
    appendSignalEvent({ v: 1, type: 'ground', at: now, id, grounding: shadowGrounding(evidence, now) }, user);

    // The answer does not wait for these.
    void shadowGate(signal, user);
    void archiveSignal(signal, user).catch(() => { /* the archive is only a copy */ });
    void trackSignal(signal, user);
    return { ok: true, signal };
};

/** Checks that evidence written like a tool name is a real tool. Evidence in plain words cannot be checked. */
export const shadowGrounding = (refs: readonly string[], at: number = Date.now()): SignalGroundingShadow => {
    if (refs.length === 0) return { at, verdict: 'uncited', missing: [] };
    const missing = refs.filter(r => /^[a-z][a-z0-9_]*$/.test(r) && !DESK_TOOL_NAMES.includes(r));
    return { at, verdict: missing.length > 0 ? 'missing' : 'cited', missing };
};

const loadTradeLog = async (user: string): Promise<LoggedTrade[]> => {
    try {
        return (await getUserProfile(user))?.tradeLog ?? [];
    } catch {
        return [];
    }
};

/** Records what the market check of a real trade plan would have said about this signal. Paper trades don't count as history. */
export const shadowGate = async (
    signal: SignalRecord,
    user: string,
    deps: {
        history?: LoggedTrade[];
        fetchInput?: (symbol: string, history: LoggedTrade[]) => Promise<GateInput | null>;
    } = {},
): Promise<void> => {
    let gate: SignalGateShadow;
    try {
        const { fetchGateInputData, runProgrammaticGate } = await import('../validation/GateKeeperService');
        const history = filterTradesBySimulationMode(deps.history ?? await loadTradeLog(user), 'real');
        const gateInput = await (deps.fetchInput ?? fetchGateInputData)(signal.coin, history);
        if (gateInput) {
            const { pass, confidenceCap, reason } = runProgrammaticGate(gateInput);
            gate = { status: pass ? 'pass' : 'refused', at: Date.now(), confidenceCap, reason };
        } else {
            gate = { status: 'unavailable', at: Date.now(), reason: 'market data fetch returned nothing' };
        }
    } catch (e) {
        gate = { status: 'unavailable', at: Date.now(), reason: e instanceof Error ? e.message : String(e) };
    }
    appendSignalEvent({ v: 1, type: 'gate', at: gate.at, id: signal.id, gate }, user);
};
