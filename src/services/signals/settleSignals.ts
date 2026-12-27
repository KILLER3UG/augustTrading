/**
 * Grades open signals against real prices, a few at a time. A signal stays open when its prices cannot be fetched for the
 * whole time since it was given: a missing part could hide the entry.
 */

import type { SignalBaseRate, SignalRecord, SignalRefusalRecord, SignalResolution } from '../../types/signal';
import { getActiveUsername } from '../../utils/activeUser';
import { syncCaseArchive } from '../learning/caseBook/gradedCases';
// Uses the Rust version in the desktop app and the same rules in TypeScript everywhere else.
import { resolveSignal } from '../trade/rustQuantBridge';
import { momentumBaselineFor } from './baselineLane';
import { baseRateFor } from './signalAccuracy';
import { appendSignalEvent, foldRefusals, readSignalEvents, readSignals, recordSignalResolution } from './signalLedger';
import { crossCheckBars, fetchBinanceCandles, fetchBinanceCandlesFrom, fetchOkxCandles, okxInstId } from './signalMarketData';
import { openSignalsOldestFirst, takeTurn } from './signalOrder';
import { SIGNAL_BAR_MS, type ResolutionDraft, type SignalCandle } from './signalResolver';
import { fetchSignalTape, type SignalTape } from './signalTape';

/** Each one costs requests to an exchange, and opening the signal list starts a pass. */
const MAX_SIGNALS_PER_PASS = 4;
const MAX_REFUSALS_PER_PASS = 2;
const COOLDOWN_MS = 60_000;
const NO_PRICES = 'could not get the prices for this signal';

export interface SettleOutcome {
    attempted: number;
    resolved: number;
    skipped: { id: string; reason: string }[];
}

let lastPassAt = 0;
/** When each signal was last tried, so that they take turns. */
const signalTriedAt = new Map<string, number>();
const refusalTriedAt = new Map<string, number>();

/** The 1-minute candles inside one 5-minute bar, from the same exchange. */
const fetchMinutes = async ({ coin }: SignalRecord, source: SignalTape['source'], barTime: number): Promise<SignalCandle[]> => {
    const barEnd = barTime + SIGNAL_BAR_MS;
    let minutes: SignalCandle[] | null;
    if (source === 'okx') {
        const fetched = await fetchOkxCandles(okxInstId(coin) ?? '', '1m', 300);
        minutes = fetched.ok ? fetched.candles : null;
    } else {
        minutes = await fetchBinanceCandlesFrom(coin, '1m', barTime, barEnd - 1);
    }
    return (minutes ?? []).filter(m => m.time >= barTime && m.time < barEnd);
};

/** The result, or null while the signal is open. Asks for 1-minute candles only when one bar touched both levels. */
const resolveWithMinutes = async (signal: SignalRecord, { candles, source }: SignalTape, now: number): Promise<ResolutionDraft | null> => {
    const draft = await resolveSignal(signal, candles, [], now);
    const exitBar = draft?.ambiguous ? candles.find(c => c.time === draft.exitAt) : undefined;
    if (!exitBar) return draft;
    const minutes = await fetchMinutes(signal, source, exitBar.time);
    return (minutes.length > 0 ? await resolveSignal(signal, candles, minutes, now) : null) ?? draft;
};

/** What the same levels, and a simple rule without any model, did on the same candles. */
const baselineFor = (signal: SignalRecord, candles: readonly SignalCandle[]): SignalBaseRate | null => {
    const baseRate = baseRateFor(signal, candles);
    const rule = momentumBaselineFor(candles);
    if (!baseRate || !rule || rule.hitRate === null) return baseRate;
    return {
        ...baseRate,
        ruleHitRate: rule.hitRate,
        ruleFills: rule.fills,
        ...(rule.expectancyR !== null ? { ruleExpectancyR: rule.expectancyR } : {}),
    };
};

/** Grades one signal. Returns why it could not, or null when it did. */
const settleSignal = async (signal: SignalRecord, user: string, now: number): Promise<string | null> => {
    const tape = await fetchSignalTape(signal, now);
    if (!tape) return NO_PRICES;
    const isOkx = tape.source === 'okx';
    const otherExchange = isOkx ? await fetchBinanceCandles(signal.coin, '5m', 300) : null;
    const draft = await resolveWithMinutes(signal, tape, now);
    if (!draft) return 'still open';
    const base = baselineFor(signal, tape.candles);
    const resolution: SignalResolution = {
        ...draft,
        at: Date.now(),
        crossCheck: isOkx ? crossCheckBars(tape.candles, otherExchange, draft.usedBarTimes) : 'unavailable',
        primarySource: tape.source,
        ...(base ? { base } : {}),
    };
    const saved = recordSignalResolution(signal.id, resolution, user);
    return saved.ok ? null : saved.error ?? 'the ledger refused the resolution';
};

/** Runs `settle` for each row, one after another. */
const settleAll = async <T extends { id: string }>(
    rows: readonly T[],
    settle: (row: T) => Promise<string | null>,
): Promise<SettleOutcome> => {
    const out: SettleOutcome = { attempted: rows.length, resolved: 0, skipped: [] };
    for (const row of rows) {
        const reason = await settle(row);
        if (reason === null) out.resolved += 1;
        else out.skipped.push({ id: row.id, reason });
    }
    return out;
};

/** Grades the open signals whose turn it is. `force` skips the wait between passes, not the limit per pass. */
export const settleDueSignals = async (
    user: string = getActiveUsername(),
    options: { force?: boolean } = {},
): Promise<SettleOutcome> => {
    const now = Date.now();
    if (!options.force && now - lastPassAt < COOLDOWN_MS) return { attempted: 0, resolved: 0, skipped: [] };
    lastPassAt = now;
    const open = openSignalsOldestFirst(readSignals(user)).map(r => r.signal);
    const due = takeTurn(open, s => s, signalTriedAt, MAX_SIGNALS_PER_PASS, now);
    const out = await settleAll(due, signal => settleSignal(signal, user, now));
    if (out.resolved > 0) {
        // Copied now, because old signals drop out of the list.
        try {
            await syncCaseArchive(user);
        } catch { /* the result itself is saved */ }
        void import('../learning/trainingData/trainingArchive').then(m => m.syncTrainingArchive({ user })).catch(() => {});
    }
    return out;
};

const REFUSAL_OUTCOMES = {
    won: 'would_win',
    lost: 'would_lose',
    expired: 'would_expire',
    never_triggered: 'never_triggered',
} as const;

const settleRefusal = async (refusal: SignalRefusalRecord, user: string, now: number): Promise<string | null> => {
    const tape = await fetchSignalTape(refusal, now);
    if (!tape) return NO_PRICES;
    const result = await resolveSignal(refusal, tape.candles, [], now);
    if (!result) return 'still inside its window';
    const at = Date.now();
    const saved = appendSignalEvent({
        v: 1, type: 'refuse_resolve', at, id: refusal.id,
        refusalResolution: {
            at,
            outcome: REFUSAL_OUTCOMES[result.status],
            grossR: result.grossR,
            outcomeR: result.outcomeR,
            rule: refusal.rule,
        },
    }, user);
    return saved.ok ? null : saved.error ?? 'the ledger refused the resolution';
};

/** Grades calls that August refused after losses, to show what they would have done. They count in no track record. */
export const settleRefusedSignals = async (user: string = getActiveUsername()): Promise<SettleOutcome> => {
    const now = Date.now();
    const open = foldRefusals(readSignalEvents(user)).filter(r => r.status === 'open').map(r => r.refusal);
    const due = takeTurn(open, r => r, refusalTriedAt, MAX_REFUSALS_PER_PASS, now);
    return settleAll(due, refusal => settleRefusal(refusal, user, now));
};
