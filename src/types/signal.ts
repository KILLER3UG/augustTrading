/**
 * A signal is August's own call: direction, three prices and an end time. It is checked later against the market. It is
 * not a trade. Events are only added and never changed, so the record can't be made to look better afterwards.
 */

export type SignalDirection = 'long' | 'short';

/** Which kind of memory the model had for this signal, to compare the results of each kind. Older rows don't have it. */
export interface SignalMemoryRecipe {
    id: 'scan' | 'plan' | 'review';
    /** The composed slice's size as sent (chars). */
    chars: number;
    /** Which LOAD blocks composed the slice, in composition order. */
    blocks: readonly string[];
}

/**
 * `open` until it ends or a level is reached; everything else is final. If stop and target were in one candle it counts
 * as lost, with `ambiguous: true`.
 */
export type SignalStatus = 'open' | 'won' | 'lost' | 'expired' | 'never_triggered';

export interface SignalLevels {
    entry: number;
    stop: number;
    target: number;
}

export interface SignalRecord extends SignalLevels {
    id: string;
    coin: string;
    direction: SignalDirection;
    emittedAt: number;
    expiresAt: number;
    /** What the model based the call on. Checked, but it never blocks. */
    evidenceRefs: string[];
    /**
     * A mark of the market data at that moment, to see whether two signals saw the same. `unavailable` without live
     * data.
     */
    dataHash: string;
    /** The live price at that moment, if there was one. */
    markAtEmit?: number;
    provider: string;
    model: string;
    /** The version of the emit_signal prompt. */
    promptVersion: string;
    /** See `SignalMemoryRecipe`. */
    memoryRecipe?: SignalMemoryRecipe;
    source: 'signal';
    thesis: string;
    /**
     * What must happen before the entry counts, in the model's words. Only shown: the result is still worked out from
     * `entry`.
     */
    trigger?: string;
    /** The model's own confidence from 1 to 4. It is compared with the results and never blocks. */
    conviction?: number;
    /** Optional attribution dimensions for grouped calibration rollups. */
    skillSlug?: string;
    marketRegime?: string;
    htfAligned?: boolean;
    hadUserDrawings?: boolean;
    /**
     * `desk` for August itself, `agent:<name>` for an outside agent. The name is what the agent says. Older rows are
     * all from the desk.
     */
    harness?: string;
    /** Optional entry-time technical/derivatives snapshot captured at emission. */
    indicatorsAtEntry?: import('./paper').TradeIndicatorSnapshot;
}

/** What the trade check would have said. It never refuses a signal, but shows later whether it would have been right. */
export interface SignalGateShadow {
    status: 'pass' | 'refused' | 'unavailable';
    at: number;
    refusal?: string;
    confidenceCap?: number;
    reason?: string;
}

/** `missing` lists tools that don't exist. Plain text can't be checked. */
export interface SignalGroundingShadow {
    at: number;
    verdict: 'cited' | 'uncited' | 'missing';
    missing: string[];
}

/**
 * The same stop and target distances, entered at every candle. The signal is compared with this. `hitRate` = won / (won
 * + lost + expired).
 */
export interface SignalBaseRate {
    samples: number;
    hitRate: number;
    horizonBars: number;
    riskPct: number;
    rewardPct: number;
    /** The hit rate of a simple rule (price crosses the SMA20) on the same candles. Missing with too few of them. */
    ruleHitRate?: number;
    ruleFills?: number;
    /** The simple rule's average R after costs. Its targets differ, so compare R and not only the hit rate. */
    ruleExpectancyR?: number;
}

export interface SignalResolution {
    status: Exclude<SignalStatus, 'open'>;
    at: number;
    /** R before costs. A loss can be more than 1R when the price jumped over the stop. */
    grossR: number;
    /** Round-trip cost in R (taker fee + assumed slippage, both sides). */
    feeR: number;
    /** grossR − feeR. Zero for `never_triggered` (nothing was filled). */
    outcomeR: number;
    /** The coarse bars the decision actually read, ascending by open time. */
    usedBarTimes: number[];
    path: 'bar' | '1m';
    /** Stop and target in the same candle, and 1-minute candles don't settle it. Counts as lost. */
    ambiguous: boolean;
    triggeredAt?: number;
    exitAt?: number;
    exitPrice?: number;
    /** The candle opened beyond the stop, so the loss is more than 1R. */
    gapAdjusted?: boolean;
    /** How far the candle's open was from the entry that was assumed, in R. Shows how realistic the entry was. */
    entryOpenR?: number;
    /** The same for the exit. Missing when there was no entry. */
    exitOpenR?: number;
    /** OKX compared with Binance. `unavailable` means it couldn't be compared, not that they agree. */
    crossCheck: 'agree' | 'disagree' | 'unavailable';
    /** Whose candles decided. Binance only when OKX failed, and then there is no comparison. */
    primarySource: 'okx' | 'binance';
    /** Peak favorable excursion over the held window (>= 0R). Absent on
     *  never_triggered or pre-Phase-4 rows. */
    mfeR?: number;
    /** Peak adverse excursion over the held window (<= 0R). Absent on
     *  never_triggered or pre-Phase-4 rows. */
    maeR?: number;
    /** Missing on older rows and with too few candles. */
    base?: SignalBaseRate;
}

export type SignalEvent =
    | { v: 1; type: 'emit'; at: number; id: string; signal: SignalRecord }
    | { v: 1; type: 'gate'; at: number; id: string; gate: SignalGateShadow }
    | { v: 1; type: 'ground'; at: number; id: string; grounding: SignalGroundingShadow }
    | { v: 1; type: 'resolve'; at: number; id: string; resolution: SignalResolution }
    | { v: 1; type: 'refuse'; at: number; id: string; refusal: SignalRefusalRecord }
    | { v: 1; type: 'refuse_resolve'; at: number; id: string; refusalResolution: SignalRefusalResolution };

/**
 * A signal that a protection rule refused. It is kept with its levels, so that it can be checked later whether the rule
 * was right. It never counts as a signal.
 */
export interface SignalRefusalRecord extends SignalLevels {
    id: string;
    coin: string;
    direction: SignalDirection;
    emittedAt: number;
    expiresAt: number;
    /** The rule: `cooldown`, `family-cooldown`, `drawdown` or `low-profit`. */
    rule: string;
    /** The exact reason the emit path returned to the model. */
    reason: string;
    /** The model's own confidence, if it gave one. */
    conviction?: number;
    markAtEmit?: number;
}

/** What would have happened, worked out like a real signal. */
export type SignalRefusalOutcome = 'would_win' | 'would_lose' | 'would_expire' | 'never_triggered' | 'ungradeable';

export interface SignalRefusalResolution {
    at: number;
    outcome: SignalRefusalOutcome;
    /** R after costs; 0 without an entry. */
    grossR: number;
    outcomeR: number;
    rule: string;
}

/** One signal put together from its events. Parts that haven't happened yet are missing. */
export interface SignalRow {
    signal: SignalRecord;
    gate?: SignalGateShadow;
    grounding?: SignalGroundingShadow;
    resolution?: SignalResolution;
    status: SignalStatus;
}

export interface SignalSummary {
    emitted: number;
    open: number;
    won: number;
    lost: number;
    expired: number;
    neverTriggered: number;
    /** won / (won + lost + expired). A signal without an entry is no loss. Null while there is nothing to count. */
    hitRate: number | null;
    /** Mean `outcomeR` over fills. Null when nothing has filled. */
    expectancyR: number | null;
    /** ambiguous / fills. Null when nothing has filled. */
    ambiguityRate: number | null;
    /** The average of the signals' own comparison rates, or null. */
    baseRate: number | null;
    /** hitRate − baseRate, in probability points. Null when either side is. */
    lift: number | null;
    /** The average R of the signals the check would have refused, and of those it passed. Null while a side is empty. */
    shadowRefusedR: number | null;
    shadowPassedR: number | null;
}
