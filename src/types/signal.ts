/**
 * The signal ledger vocabulary.
 *
 * A signal is the harness's own call: a direction, three prices and an expiry,
 * emitted by the desk through `emit_signal` and settled later against the tape.
 * It is NOT a journal trade (nothing was executed) and NOT a skill (a single
 * call is not a belief). The ledger is append-only: an emission is one event,
 * its shadow checks are more events, and its resolution is another — nothing is
 * ever rewritten, so a later correction cannot make the record look prescient.
 */

export type SignalDirection = 'long' | 'short';

/** WHICH task-context memory slice recipe the emitting turn read
 *  (Enhancement 5, 2026-11-18). The ledger half of the attribution: joined
 *  with resolutions, hit-rate-vs-base-rate can be measured PER RECIPE —
 *  which LOAD recipe accompanied hits vs misses. Absent on rows emitted
 *  before the field shipped (and on turns that composed no slice). */
export interface SignalMemoryRecipe {
    id: 'scan' | 'plan' | 'review';
    /** The composed slice's size as sent (chars). */
    chars: number;
    /** Which LOAD blocks composed the slice, in composition order. */
    blocks: readonly string[];
}

/** Where a signal stands. `open` means the expiry has not passed and neither
 *  level has been touched; every other value is terminal. There is no
 *  `ambiguous` STATUS — an unknowable bar order resolves stop-first and carries
 *  `ambiguous: true`, so the conservative loss stays a loss. */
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
    /** What the call rests on, as the model stated it (tool names, levels,
     *  notebook files). Checked in shadow — never used to block. */
    evidenceRefs: string[];
    /** FNV-1a of the tape the app knew at emission (coin + live mark + forming
     *  candle). `unavailable` when the turn had no live tape to hash. A hash is
     *  a fingerprint, not a restatement: it proves two emissions saw the same
     *  snapshot, not what the snapshot said. */
    dataHash: string;
    /** The mark the app knew at emission — the number the model could have
     *  seen. Optional because a turn without a live feed has none. */
    markAtEmit?: number;
    provider: string;
    model: string;
    /** The emit_signal prompt revision, so a change in the tool's wording is
     *  visible in the record even when the model id is unchanged. */
    promptVersion: string;
    /** The task-context memory slice recipe the emitting turn read — see
     *  `SignalMemoryRecipe`. Omitted when the turn composed none. */
    memoryRecipe?: SignalMemoryRecipe;
    source: 'signal';
    thesis: string;
    /** The condition the call waits for before the entry counts, in the
     *  model's words ("15m close back above 99.5k"). Display and review only:
     *  the resolver still fills at `entry`, so a row without one reads
     *  "price reaches entry". Absent on rows emitted before the field shipped. */
    trigger?: string;
    /** The model's own evidence-anchored conviction (1-4, the written rubric
     *  in the tool description), when it self-reported one. Calibration reads
     *  this against outcomeR; absent on rows emitted before the field shipped.
     *  It is a self-report, never a gate. */
    conviction?: number;
    /** Optional attribution dimensions for grouped calibration rollups. */
    skillSlug?: string;
    marketRegime?: string;
    htfAligned?: boolean;
    hadUserDrawings?: boolean;
    /** Which harness emitted the call: `desk` (August's own seat) or
     *  `agent:<name>` (an external agent through Agent access; the name is
     *  self-reported — attribution, never trust). Absent on older rows,
     *  which were all the desk's. */
    harness?: string;
    /** Optional entry-time technical/derivatives snapshot captured at emission. */
    indicatorsAtEntry?: import('./paper').TradeIndicatorSnapshot;
}

/** The programmatic gate, run in SHADOW: it never refuses an emission, it
 *  records what it would have said. The resolution fold can then ask whether
 *  the refusals were right — a gate that refuses winners is as costly as one
 *  that passes losers. */
export interface SignalGateShadow {
    status: 'pass' | 'refused' | 'unavailable';
    at: number;
    refusal?: string;
    confidenceCap?: number;
    reason?: string;
}

/** The evidence check, also shadow. `missing` names tool-like refs that are
 *  not real desk tools; prose refs are citations the app cannot machine-check. */
export interface SignalGroundingShadow {
    at: number;
    verdict: 'cited' | 'uncited' | 'missing';
    missing: string[];
}

/** The same bracket geometry entered at every bar of the same tape — the
 *  baseline the signal's hit rate is measured against. `hitRate` uses the
 *  resolver's fill definition (won / (won + lost + expired)). */
export interface SignalBaseRate {
    samples: number;
    hitRate: number;
    horizonBars: number;
    riskPct: number;
    rewardPct: number;
    /** The same tape under a FIXED mechanical rule (SMA20 cross long, the
     *  bracket geometry below), resolved by the same resolver — the
     *  "does the harness beat a fixed rule" baseline (O-08). Absent when the
     *  tape was too short to sample. */
    ruleHitRate?: number;
    ruleFills?: number;
    /** The fixed rule's mean net R per filled entry on the same tape — what
     *  the model's own outcomeR is compared against (O-08: the rule trades a
     *  1:2 bracket, so a hit rate alone would compare different geometries). */
    ruleExpectancyR?: number;
}

export interface SignalResolution {
    status: Exclude<SignalStatus, 'open'>;
    at: number;
    /** Signed R before costs: +R:R on a win, −1 on a stop-price fill, LESS
     *  than −1 when the exit bar opened beyond the stop (the gap rule), and
     *  the mark's signed distance on an expiry. */
    grossR: number;
    /** Round-trip cost in R (taker fee + assumed slippage, both sides). */
    feeR: number;
    /** grossR − feeR. Zero for `never_triggered` (nothing was filled). */
    outcomeR: number;
    /** The coarse bars the decision actually read, ascending by open time. */
    usedBarTimes: number[];
    path: 'bar' | '1m';
    /** Same-bar stop and target with no 1m series to order them (or a 1m bar
     *  that also contains both): settled stop-first. */
    ambiguous: boolean;
    triggeredAt?: number;
    exitAt?: number;
    exitPrice?: number;
    /** The exit bar OPENED beyond the stop, so the fill is the open — the stop
     *  price was never printed. The loss exceeds 1R by the gap. Absent when
     *  the exit filled at the stop or the target. */
    gapAdjusted?: boolean;
    /** Signed R between the trigger bar's OPEN and the assumed entry fill —
     *  how far a real limit fill could have differed from the assumed one
     *  (favorable when the bar gapped through the level in the fill's favor).
     *  Measured on every filled outcome; the fill-realism aggregate reads it. */
    entryOpenR?: number;
    /** The same measure on the exit bar: signed R at the exit bar's OPEN
     *  instead of the assumed exit price. Absent on `never_triggered`. */
    exitOpenR?: number;
    /** OKX (primary) vs Binance (cross-check) over the bars that decided this
     *  resolution. `unavailable` means the cross-check could not run — it is
     *  not agreement. */
    crossCheck: 'agree' | 'disagree' | 'unavailable';
    /** The exchange whose candles decided this row. OKX is primary; a Binance
     *  fallback is named rather than silently substituting, and it always
     *  carries `crossCheck: 'unavailable'` because no second source saw it. */
    primarySource: 'okx' | 'binance';
    /** Peak favorable excursion over the held window (>= 0R). Absent on
     *  never_triggered or pre-Phase-4 rows. */
    mfeR?: number;
    /** Peak adverse excursion over the held window (<= 0R). Absent on
     *  never_triggered or pre-Phase-4 rows. */
    maeR?: number;
    /** What the SAME levels would have done entering at every bar of the same
     *  tape. Absent on resolutions written before the accuracy fold shipped and
     *  when the tape was too short to sample. */
    base?: SignalBaseRate;
}

export type SignalEvent =
    | { v: 1; type: 'emit'; at: number; id: string; signal: SignalRecord }
    | { v: 1; type: 'gate'; at: number; id: string; gate: SignalGateShadow }
    | { v: 1; type: 'ground'; at: number; id: string; grounding: SignalGroundingShadow }
    | { v: 1; type: 'resolve'; at: number; id: string; resolution: SignalResolution }
    | { v: 1; type: 'refuse'; at: number; id: string; refusal: SignalRefusalRecord }
    | { v: 1; type: 'refuse_resolve'; at: number; id: string; refusalResolution: SignalRefusalResolution };

/** A PROTECTION refusal: the desk tried to emit a signal and one of the four
 *  deterministic "stop digging" rules refused the write. The refusal is
 *  recorded with the FULL refused geometry so the same resolver can later
 *  grade what the protections blocked — a rule that never gets measured could
 *  block winners forever, and a trader can only trust a refusal they can
 *  audit. It is NOT a signal: it never enters the ledger's signal list, the
 *  tracker never adopts it, and the scorecard never counts it. */
export interface SignalRefusalRecord extends SignalLevels {
    id: string;
    coin: string;
    direction: SignalDirection;
    emittedAt: number;
    expiresAt: number;
    /** The protection that refused, as its module names it
     *  (`cooldown` | `family-cooldown` | `drawdown` | `low-profit`). */
    rule: string;
    /** The exact reason the emit path returned to the model. */
    reason: string;
    /** The model's self-reported conviction on the refused call, when it gave
     *  one — the calibration of "the desk wanted to speak but was stopped". */
    conviction?: number;
    markAtEmit?: number;
}

/** What the refused call would have done, resolved by the same resolver on
 *  the same tape discipline as a real signal. */
export type SignalRefusalOutcome = 'would_win' | 'would_lose' | 'would_expire' | 'never_triggered' | 'ungradeable';

export interface SignalRefusalResolution {
    at: number;
    outcome: SignalRefusalOutcome;
    /** The refused call's would-be signed R after costs (0 on
     *  never_triggered / ungradeable). A refusal that blocked a +2R call is
     *  visible as exactly that. */
    grossR: number;
    outcomeR: number;
    rule: string;
}

/** One signal folded from its events. `gate`/`grounding` are absent until the
 *  shadow checks land; `resolution` is absent while the signal is open. */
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
    /** won / (won + lost + expired) — fills only; `never_triggered` is not a
     *  loss. Null when nothing has filled. */
    hitRate: number | null;
    /** Mean `outcomeR` over fills. Null when nothing has filled. */
    expectancyR: number | null;
    /** ambiguous / fills. Null when nothing has filled. */
    ambiguityRate: number | null;
    /** Mean of each resolved signal's own same-levels base rate. Null until at
     *  least one resolution carries a base (added 2026-10-30). */
    baseRate: number | null;
    /** hitRate − baseRate, in probability points. Null when either side is. */
    lift: number | null;
    /** The shadow gate's two sides, resolved: the mean R of emissions it would
     *  have refused vs the ones it passed. Each is null until that side has a
     *  resolved fill — an empty side is not a zero. */
    shadowRefusedR: number | null;
    shadowPassedR: number | null;
}
