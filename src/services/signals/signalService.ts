/**
 * signalService — emission, the two shadow checks, and settlement.
 *
 * EMISSION is a deterministic write: the tool's levels are validated here, not
 * by the model, and the record is appended before any shadow work starts. The
 * two shadows NEVER block an emission (owner scope, phase 1):
 *
 *  · gate   — the same programmatic gate `present_trade` runs, recorded as what
 *             it WOULD have said (status + confidence cap + reason);
 *  · ground — an evidence check: tool-like refs must name real desk tools,
 *             prose refs are citations the app cannot machine-check.
 *
 * SETTLEMENT is bounded and conservative: at most a few signals per pass, one
 * 5m OKX series each with a Binance cross-check, a 1m drill-down only when a
 * coarse bar contains both levels, and NO resolution when the tape does not
 * reach back to the emission (an app closed for a weekend must not read as
 * "never triggered").
 */

import type {
    SignalGateShadow,
    SignalGroundingShadow,
    SignalMemoryRecipe,
    SignalRecord,
    SignalRefusalRecord,
    SignalRefusalResolution,
    SignalResolution,
} from '../../types/signal';
import type { SignalCandle } from './signalResolver';
import { bracketError, SIGNAL_BAR_MS } from './signalResolver';
import { appendSignalEvent, foldRefusals, readSignalEvents, readSignals, recordSignalResolution, signalEndedAt } from './signalLedger';
import { openSignalsOldestFirst, takeTurn } from './signalOrder';
import { fetchSignalTape } from './signalTape';
import { signalProtectionVerdict } from './signalProtections';
import {
    crossCheckBars,
    fetchBinanceCandles,
    fetchBinanceCandlesFrom,
    fetchOkxCandles,
    normalizeCoin,
    okxInstId,
} from './signalMarketData';
import { getActiveUsername } from '../../utils/activeUser';
import { DESK_TOOL_NAMES } from '../../utils/toolKinds';
import { parseConviction } from '../../utils/convictionScale';
import { baseRateFor, scoreSignals, type SignalScorecard } from './signalAccuracy';
import { momentumBaselineFor } from './baselineLane';
import { calibrationVerdict, type CalibrationVerdict } from './signalCalibration';
import { calibrateByDimensions, type SignalCalibrationBucket } from './signalCalibration';
import type { LoggedTrade } from '../../types/trade';
import type { GateInput } from '../validation/GateKeeperService';
import { filterTradesBySimulationMode } from '../tracking/paperExecution';
// The Rust quant cores inside Tauri, the identical TypeScript cores everywhere else.
import { resolveSignal as resolveSignalViaRust } from '../trade/rustQuantBridge';
import { getUserProfile } from '../infrastructure/dbService';
import { syncCaseArchive } from '../learning/caseBook';

/** Bump when the emit_signal description or parameter semantics change. The
 *  value is stored on every emission, so a later accuracy comparison can tell
 *  two prompt generations apart without guessing from dates. */
export const EMIT_SIGNAL_PROMPT_VERSION = 'emit-signal-v2';

export const MIN_EXPIRY_MINUTES = 15;
export const MAX_EXPIRY_MINUTES = 24 * 60;
/** How many open signals one settlement pass may fetch. A feed mount is a UI
 *  action; it must not fan out one series per signal ever emitted. */
export const MAX_SETTLE_PER_RUN = 4;
const SETTLE_COOLDOWN_MS = 60_000;

const fnv1a = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
};

export interface EmitSignalInput {
    coin?: unknown;
    direction?: unknown;
    entry?: unknown;
    stop?: unknown;
    target?: unknown;
    expiresInMinutes?: unknown;
    thesis?: unknown;
    evidence?: unknown;
    /** Optional: the condition that arms the entry, in words. */
    trigger?: unknown;
    /** The model's self-reported evidence conviction, 1-4 (the written
     *  rubric in the tool description). Optional; a PROVIDED-but-invalid
     *  value refuses rather than clamping, so the calibration ledger never
     *  grades a number the model did not mean. */
    conviction?: unknown;
}

export interface EmitSignalContext {
    defaultSymbol?: string | null;
    markAtEmit?: number | null;
    formingCandle?: { time: number; open: number; high: number; low: number; close: number } | null;
    provider?: string;
    model?: string;
    user?: string;
    /** Attribution (Enhancement 5): the task-context slice recipe the
     *  emitting turn read. Stamped onto the record when present. */
    memoryRecipe?: SignalMemoryRecipe;
    /** Optional attribution tags for grouped calibration rollups. */
    skillSlug?: string;
    marketRegime?: string;
    htfAligned?: boolean;
    hadUserDrawings?: boolean;
    /** `desk` or `agent:<name>` — see `SignalRecord.harness`. */
    harness?: string;
}

export type EmitSignalOutcome =
    | { ok: true; signal: SignalRecord }
    | { ok: false; error: string };

const asPrice = (value: unknown): number | null => {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};

export const emitSignal = (input: EmitSignalInput, context: EmitSignalContext = {}): EmitSignalOutcome => {
    const coin = normalizeCoin(String(input.coin ?? context.defaultSymbol ?? ''));
    if (!coin) return { ok: false, error: 'coin is required (or open the chart on the instrument)' };
    const rawDirection = String(input.direction ?? '').toLowerCase();
    if (rawDirection !== 'long' && rawDirection !== 'short') {
        return { ok: false, error: 'direction must be long or short' };
    }
    const entry = asPrice(input.entry);
    const stop = asPrice(input.stop);
    const target = asPrice(input.target);
    if (entry === null || stop === null || target === null) {
        return { ok: false, error: 'entry, stop and target must be positive prices' };
    }
    const levels = { entry, stop, target };
    const bracket = bracketError(levels, rawDirection);
    if (bracket) return { ok: false, error: bracket };

    const minutes = Math.round(Number(input.expiresInMinutes));
    if (!Number.isFinite(minutes) || minutes < MIN_EXPIRY_MINUTES || minutes > MAX_EXPIRY_MINUTES) {
        return { ok: false, error: `expiresInMinutes must be between ${MIN_EXPIRY_MINUTES} and ${MAX_EXPIRY_MINUTES}` };
    }
    const thesis = String(input.thesis ?? '').trim();
    if (thesis.length < 8) return { ok: false, error: 'thesis is required — one sentence on what this call rests on' };
    const refs = (Array.isArray(input.evidence) ? input.evidence : [])
        .map(e => String(e ?? '').trim())
        .filter(Boolean)
        .slice(0, 8)
        .map(e => (e.length > 120 ? `${e.slice(0, 117)}…` : e));
    if (refs.length === 0) return { ok: false, error: 'evidence is required — name the readings or levels the call rests on' };
    const rawTrigger = String(input.trigger ?? '').replace(/\s+/g, ' ').trim();
    const trigger = rawTrigger.length > 160 ? `${rawTrigger.slice(0, 157)}…` : rawTrigger;
    const conviction = input.conviction === undefined || input.conviction === null
        ? null
        : parseConviction(input.conviction);
    if (conviction === null && input.conviction !== undefined && input.conviction !== null) {
        return { ok: false, error: 'conviction must be an integer 1-4, rated against the rubric in the tool description' };
    }

    const now = Date.now();
    const user = context.user ?? getActiveUsername();
    const mark = typeof context.markAtEmit === 'number' && Number.isFinite(context.markAtEmit)
        ? context.markAtEmit
        : undefined;
    // Protections read SETTLED signals only: a losing streak, a drawdown or a
    // window that is not paying for its costs stops the next call from being
    // written at all. Refusing here keeps the ledger honest — no row for a
    // call the app would not stand behind.
    const protection = signalProtectionVerdict(
        readSignals(user).map(row => ({
            coin: row.signal.coin,
            direction: row.signal.direction,
            outcomeR: row.resolution ? row.resolution.outcomeR : null,
            // When it ended, not when it was graded: last week's loss graded today must not pause today.
            settledAt: row.resolution ? signalEndedAt(row) : null,
        })),
        { coin, direction: rawDirection, now },
    );
    if (protection.blocked) {
        // The refusal is RECORDED with the full refused geometry (the same
        // fields an emit would have written), so the protections themselves
        // become falsifiable: settleRefusedSignals grades what the rules
        // blocked with the same resolver, and the feed can say whether
        // "stop digging" is blocking winners. A failed append never changes
        // the rejection — the trader's answer stays the refusal.
        const refusedAt = now;
        const refusalId = `refuse-${refusedAt}-${Math.random().toString(36).slice(2, 8)}`;
        const refusal: SignalRefusalRecord = {
            id: refusalId,
            coin,
            direction: rawDirection,
            ...levels,
            emittedAt: refusedAt,
            expiresAt: refusedAt + minutes * 60_000,
            rule: protection.rule ?? 'unknown',
            reason: protection.reason ?? 'signal blocked by a protection',
            ...(conviction !== null ? { conviction } : {}),
            ...(mark !== undefined ? { markAtEmit: mark } : {}),
        };
        const refusalWrite = appendSignalEvent({ v: 1, type: 'refuse', at: refusedAt, id: refusalId, refusal }, user);
        if (!refusalWrite.ok) console.warn('[SignalService] refusal record not saved:', refusalWrite.error);
        return { ok: false, error: protection.reason ?? 'signal blocked by a protection' };
    }
    const forming = context.formingCandle;
    const tape = [
        coin,
        mark ?? 'na',
        forming ? `${forming.time}:${forming.open}:${forming.high}:${forming.low}:${forming.close}` : 'na',
    ].join('|');
    const id = `sig-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const signal: SignalRecord = {
        id,
        coin,
        direction: rawDirection,
        ...levels,
        emittedAt: now,
        expiresAt: now + minutes * 60_000,
        evidenceRefs: refs,
        dataHash: fnv1a(tape),
        ...(mark !== undefined ? { markAtEmit: mark } : {}),
        ...(conviction !== null ? { conviction } : {}),
        provider: context.provider || 'unknown',
        model: context.model || 'unknown',
        promptVersion: EMIT_SIGNAL_PROMPT_VERSION,
        // Attribution (Enhancement 5): WHICH LOAD recipe accompanied this call,
        // so hit-rate-vs-base-rate can be measured per recipe.
        ...(context.memoryRecipe ? { memoryRecipe: context.memoryRecipe } : {}),
        ...(context.skillSlug ? { skillSlug: context.skillSlug } : {}),
        ...(context.marketRegime ? { marketRegime: context.marketRegime } : {}),
        ...(typeof context.htfAligned === 'boolean' ? { htfAligned: context.htfAligned } : {}),
        ...(typeof context.hadUserDrawings === 'boolean' ? { hadUserDrawings: context.hadUserDrawings } : {}),
        ...(context.harness ? { harness: context.harness } : {}),
        source: 'signal',
        thesis: thesis.length > 280 ? `${thesis.slice(0, 277)}…` : thesis,
        ...(trigger ? { trigger } : {}),
    };

    const wrote = appendSignalEvent({ v: 1, type: 'emit', at: now, id, signal }, user);
    if (!wrote.ok) return { ok: false, error: `signal was not saved: ${wrote.error ?? 'storage refused'}` };

    // The evidence check is local and synchronous.
    const grounding = shadowGrounding(refs, now);
    appendSignalEvent({ v: 1, type: 'ground', at: now, id, grounding }, user);

    // The market gate is a network scan; it must not delay the answer.
    void shadowGate(signal, user);

    // Archive immediately so display-ledger pruning never loses this signal,
    // then upgrade with entry-time live indicators when a live mark is present.
    void import('../learning/trainingArchive').then(async archMod => {
        await archMod.upsertTrainingRecords([archMod.trainingRecordFromSignal({ signal, status: 'open' })], user);
        if (signal.markAtEmit === undefined) return;
        const snapMod = await import('../paper/paperIndicatorSnapshot');
        const snap = await snapMod.captureLiveIndicatorSnapshot({
            symbol: signal.coin,
            side: signal.direction,
            refPrice: signal.markAtEmit,
            stopLoss: signal.stop,
            asOfMs: signal.emittedAt,
        });
        if (snap) {
            await archMod.upsertTrainingRecords([
                archMod.trainingRecordFromSignal({ signal, status: 'open' }, { indicatorsAtEntry: snap }),
            ], user);
        }
    }).catch(() => { /* best-effort training archive enrichment */ });

    // The tracker adopts this open call from the ledger on its next pass. The
    // direct registration is immediate and carries the emission context; the
    // ledger adoption covers a signal emitted while the tracker was off.
    void import('../tracking/trackerService')
        .then(tracker => tracker.registerSignalForTracking(signal, user))
        .then(registered => {
            if (!registered.ok) console.warn('[Signal] tracker registration failed:', registered.error);
        })
        .catch(err => console.warn('[Signal] tracker registration failed:', err));

    return { ok: true, signal };
};

/** Tool-like refs (`snake_case`) must be real desk tools; anything with spaces
 *  is a prose citation the app cannot verify and does not pretend to. */
export const shadowGrounding = (refs: readonly string[], at: number = Date.now()): SignalGroundingShadow => {
    const toolLike = refs.filter(r => /^[a-z][a-z0-9_]*$/.test(r));
    const missing = toolLike.filter(r => !DESK_TOOL_NAMES.includes(r));
    if (refs.length === 0) return { at, verdict: 'uncited', missing: [] };
    return { at, verdict: missing.length > 0 ? 'missing' : 'cited', missing };
};

const loadLiveGateHistory = async (user: string): Promise<LoggedTrade[]> => {
    try {
        const profile = await getUserProfile(user);
        // The shadow gate grades the same real population as present_trade;
        // simulated paper rows are not pattern-memory evidence.
        return filterTradesBySimulationMode(profile?.tradeLog ?? [], 'real');
    } catch {
        return [];
    }
};

/** Dependencies are injectable so the real-history contract stays testable offline. */
export const shadowGate = async (
    signal: SignalRecord,
    user: string,
    deps: {
        history?: LoggedTrade[];
        fetchInput?: (symbol: string, history: LoggedTrade[]) => Promise<GateInput | null>;
    } = {},
): Promise<void> => {
    let shadow: SignalGateShadow;
    try {
        const gateKeeper = await import('../validation/GateKeeperService');
        const fetchInput = deps.fetchInput ?? gateKeeper.fetchGateInputData;
        const runProgrammaticGate = gateKeeper.runProgrammaticGate;
        // Filter at the call site too: an injected history must obey the same
        // real-only contract as the profile-backed default.
        const tradeHistory = filterTradesBySimulationMode(deps.history ?? await loadLiveGateHistory(user), 'real');
        const input = await fetchInput(signal.coin, tradeHistory);
        if (!input) {
            shadow = { status: 'unavailable', at: Date.now(), reason: 'market data fetch returned nothing' };
        } else {
            const out = runProgrammaticGate(input);
            shadow = out.pass
                ? { status: 'pass', at: Date.now(), confidenceCap: out.confidenceCap, reason: out.reason }
                : { status: 'refused', at: Date.now(), confidenceCap: out.confidenceCap, reason: out.reason };
        }
    } catch (e) {
        shadow = { status: 'unavailable', at: Date.now(), reason: e instanceof Error ? e.message : String(e) };
    }
    appendSignalEvent({ v: 1, type: 'gate', at: shadow.at, id: signal.id, gate: shadow }, user);
};

export interface SettleOutcome {
    attempted: number;
    resolved: number;
    skipped: { id: string; reason: string }[];
}

/** What the desk's resolved calls on this coin actually did, against the
 *  same-levels base rate. The emission receipt carries it so the NEXT call is
 *  made knowing how the last ones were graded. `thin` means the sample is too
 *  small to read — say so instead of claiming an edge. */
export const signalScorecard = (coin?: string, user: string = getActiveUsername()): SignalScorecard =>
    scoreSignals(readSignals(user).filter(r => !coin || r.signal.coin === coin));

/** Does the self-reported conviction mean anything yet? The receipt carries
 *  the verdict so the next call is made knowing whether its own 1-4 has ever
 *  tracked the outcome. `insufficient` is the honest default. */
export const signalCalibrationFor = (coin?: string, user: string = getActiveUsername()): CalibrationVerdict =>
    calibrationVerdict(readSignals(user).filter(r => !coin || r.signal.coin === coin));

/**
 * The per-dimension rollup (skill × regime × htf × drawings) over every
 * filled signal on the ledger — the PRODUCTION consumer of
 * `calibrateByDimensions`. The emit receipt carries the top buckets, so the
 * next call is made knowing in which of its own contexts the calls have
 * actually worked, and how thin each bucket still is.
 */
export const signalDimensionsFor = (user: string = getActiveUsername(), maxBuckets = 6): SignalCalibrationBucket[] =>
    calibrateByDimensions(readSignals(user)).slice(0, maxBuckets);

/** The harness a ledger row belongs to: rows from before the stamp were the desk's. */
export const harnessOf = (row: { signal: { harness?: string } }): string => row.signal.harness || 'desk';

export interface HarnessTrackRecord {
    harness: string;
    /** Every row on the ledger for this harness, filled or not. */
    emitted: number;
    scorecard: SignalScorecard;
    calibration: CalibrationVerdict;
}

/**
 * Each harness's graded record — the desk's own seat and every external agent
 * — so a harness can see how its OWN calls resolved, and the trader can see
 * which one earns trust. Built from the same ledger, resolver and scorecard as
 * the emit receipt; `scorecard.thin` is the honest "unproven".
 */
export const signalTrackRecord = (
    filter: { harness?: string; coin?: string } = {},
    user: string = getActiveUsername(),
): HarnessTrackRecord[] => {
    const rows = readSignals(user).filter(r => (!filter.coin || r.signal.coin === filter.coin)
        && (!filter.harness || harnessOf(r) === filter.harness));
    const byHarness = new Map<string, typeof rows>();
    for (const row of rows) {
        const key = harnessOf(row);
        byHarness.set(key, [...(byHarness.get(key) ?? []), row]);
    }
    return [...byHarness.entries()]
        .map(([harness, own]) => ({ harness, emitted: own.length, scorecard: scoreSignals(own), calibration: calibrationVerdict(own) }))
        .sort((a, b) => b.scorecard.fills - a.scorecard.fills || a.harness.localeCompare(b.harness));
};

let lastSettleAttempt = 0;
/** Whose turn it is to be graded (`takeTurn`), for signals and for refusals. */
const settleTriedAt = new Map<string, number>();
const refusalTriedAt = new Map<string, number>();

/**
 * Settle open signals that are worth a fetch. `force` bypasses the cooldown
 * (the feed's refresh), never the per-run bound.
 */
export const settleDueSignals = async (
    user: string = getActiveUsername(),
    options: { force?: boolean } = {},
): Promise<SettleOutcome> => {
    const now = Date.now();
    if (!options.force && now - lastSettleAttempt < SETTLE_COOLDOWN_MS) {
        return { attempted: 0, resolved: 0, skipped: [] };
    }
    lastSettleAttempt = now;
    // OLDEST-FIRST by emission (`openSignalsOldestFirst`, pinned in
    // check:contracts): the ledger folds newest-first, so slicing it directly
    // graded the four NEWEST open rows every pass and left an old open signal
    // to starve until the 150-cap pruned it whole. Rows then take turns, so one
    // that cannot be graded does not hold its place at the front.
    const open = takeTurn(openSignalsOldestFirst(readSignals(user)), r => r.signal, settleTriedAt, MAX_SETTLE_PER_RUN, now);
    const out: SettleOutcome = { attempted: open.length, resolved: 0, skipped: [] };

    for (const row of open) {
        const signal = row.signal;
        const tape = await fetchSignalTape(signal, now);
        if (!tape) {
            out.skipped.push({ id: signal.id, reason: 'could not get the prices for this signal' });
            continue;
        }
        const { candles: primary, source: primarySource } = tape;
        const cross = primarySource === 'okx' ? await fetchBinanceCandles(signal.coin, '5m', 300) : null;

        const first = await resolveSignalViaRust(signal, primary, [], now);
        if (!first) {
            out.skipped.push({ id: signal.id, reason: 'still open' });
            continue;
        }
        let draft = first;
        if (first.ambiguous) {
            const drillCoarse = primary.find(c => c.time === first.exitAt);
            if (drillCoarse) {
                let minutes: SignalCandle[] | null;
                if (primarySource === 'okx') {
                    const drilled = await fetchOkxCandles(okxInstId(signal.coin) ?? '', '1m', 300);
                    minutes = drilled.ok ? drilled.candles : null;
                } else {
                    minutes = await fetchBinanceCandlesFrom(signal.coin, '1m', drillCoarse.time, drillCoarse.time + SIGNAL_BAR_MS - 1);
                }
                const inside = (minutes ?? []).filter(c =>
                    c.time >= drillCoarse.time && c.time < drillCoarse.time + SIGNAL_BAR_MS);
                if (inside.length > 0) draft = (await resolveSignalViaRust(signal, primary, inside, now)) ?? first;
            }
        }

        const crossCheck = primarySource === 'okx'
            ? crossCheckBars(primary, cross, draft.usedBarTimes)
            : 'unavailable';
        // The baseline is computed where the tape already is. A resolution
        // written before this fold shipped simply has no `base` — the feed
        // says "no baseline", never 0. The fixed mechanical rule (N6) rides
        // the same object: "does the harness beat a rule with no model at
        // all" is answered on the same bars, by the same resolver.
        const baseRate = baseRateFor(signal, primary);
        const lane = momentumBaselineFor(primary);
        const base = baseRate
            ? (lane && lane.hitRate !== null
                ? {
                    ...baseRate,
                    ruleHitRate: lane.hitRate,
                    ruleFills: lane.fills,
                    ...(lane.expectancyR !== null ? { ruleExpectancyR: lane.expectancyR } : {}),
                }
                : baseRate)
            : undefined;
        const resolution: SignalResolution = {
            ...draft,
            at: Date.now(),
            crossCheck,
            primarySource,
            ...(base ? { base } : {}),
        };
        const wrote = recordSignalResolution(signal.id, resolution, user);
        if (wrote.ok) out.resolved += 1;
        else out.skipped.push({ id: signal.id, reason: wrote.error ?? 'the ledger refused the resolution' });
    }
    // A resolution is durable history: copy it into the case-book archive now,
    // before the display ledger's cap can prune the signal it came from. The
    // archive is a best-effort sidecar and never fails a settle pass.
    if (out.resolved > 0) {
        try { await syncCaseArchive(user); } catch { /* the archive is a copy; the ledger already holds the resolution */ }
        void import('../learning/trainingArchive').then(m => m.syncTrainingArchive({ user })).catch(() => {});
    }
    return out;
};

/** How many blocked emissions one refusal pass grades. Refusals are a
 *  shadow bookkeeping — the real signals always settle first (the boot pass
 *  and the feed both call settleDueSignals before this). */
export const MAX_REFUSAL_SETTLE_PER_RUN = 2;

/**
 * Grade blocked emissions. A protection refusal recorded by `emitSignal`
 * carries the FULL refused geometry, so the same resolver — same tape
 * discipline, same stop-first ambiguity rule, same gap honesty — answers
 * what the blocked call WOULD have done. Unresolved refusals take
 * turns, oldest first; a refusal whose tape is unreachable stays open (an
 * ungradeable refusal is never read as a would-lose). The scorecard and the
 * tracker never see these rows: they measure the harness's calls, not the
 * calls it was not allowed to make.
 */
export const settleRefusedSignals = async (
    user: string = getActiveUsername(),
): Promise<{ attempted: number; resolved: number; skipped: { id: string; reason: string }[] }> => {
    const now = Date.now();
    const waiting = foldRefusals(readSignalEvents(user)).filter(r => r.status === 'open');
    const rows = takeTurn(waiting, r => r.refusal, refusalTriedAt, MAX_REFUSAL_SETTLE_PER_RUN, now);
    const out: { attempted: number; resolved: number; skipped: { id: string; reason: string }[] } = {
        attempted: rows.length,
        resolved: 0,
        skipped: [],
    };
    for (const row of rows) {
        const refusal = row.refusal;
        // The synthetic record the resolver reads: the refusal's own geometry
        // and identity, with placeholder provenance (this call never had a
        // provider — the deterministic protections wrote it).
        const synthetic: SignalRecord = {
            id: refusal.id,
            coin: refusal.coin,
            direction: refusal.direction,
            entry: refusal.entry,
            stop: refusal.stop,
            target: refusal.target,
            emittedAt: refusal.emittedAt,
            expiresAt: refusal.expiresAt,
            evidenceRefs: [],
            dataHash: 'protection-refusal',
            provider: 'protections',
            model: 'none',
            promptVersion: 'none',
            source: 'signal',
            thesis: `refused by ${refusal.rule}: ${refusal.reason}`,
        };
        const tape = await fetchSignalTape(refusal, now);
        if (!tape) {
            out.skipped.push({ id: refusal.id, reason: 'could not get the prices for this signal' });
            continue;
        }
        const resolved = await resolveSignalViaRust(synthetic, tape.candles, [], now);
        if (!resolved) {
            out.skipped.push({ id: refusal.id, reason: 'still inside its window' });
            continue;
        }
        const outcomeMap = {
            won: 'would_win',
            lost: 'would_lose',
            expired: 'would_expire',
            never_triggered: 'never_triggered',
        } as const;
        const refusalResolution: SignalRefusalResolution = {
            at: Date.now(),
            outcome: outcomeMap[resolved.status],
            grossR: resolved.grossR,
            outcomeR: resolved.outcomeR,
            rule: refusal.rule,
        };
        const wrote = appendSignalEvent(
            { v: 1, type: 'refuse_resolve', at: refusalResolution.at, id: refusal.id, refusalResolution },
            user,
        );
        if (wrote.ok) out.resolved += 1;
        else out.skipped.push({ id: refusal.id, reason: wrote.error ?? 'the ledger refused the resolution' });
    }
    return out;
};
