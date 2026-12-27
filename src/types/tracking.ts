/**
 * The types of trade tracking. A TrackedPosition follows one plan over the bars until it closes, so that a
 * journal trade (the trader's decision) or a signal (the desk's call) can be graded afterwards.
 *
 * - MFE is never below 0 and MAE never above 0, both in R, while the position was held. Null means not measured.
 * - A gap is not an exit reason. A stop hit through a gap is still `stop`, with `gapAtOpen: true`.
 */

type TrackedSource = 'signal' | 'journal';

/** `cancelled` is a plan that never filled or was not valid. It is not a win or a loss and stays out of win rates. */
export type TrackedStatus = 'pending_entry' | 'open' | 'closed' | 'expired' | 'cancelled';

type TrackedDirection = 'long' | 'short';

export type ExitReason = 'target' | 'stop' | 'expiry' | 'manual';

/** How the bar that decided the exit was read. `stop-first` is the rule when the order cannot be known. */
export type SameCandleResolution = 'single-level' | 'stop-first' | 'ordered-1m';

export type DiagnosisOutcome = 'win' | 'loss' | 'breakeven';

/** The one thing the post-mortem would change, as a value that can be counted and filtered. */
export type DiagnosisChange = 'entry' | 'stop' | 'target' | 'sizing' | 'skip' | 'hold';

export type DiagnosisRefusal = 'thin-tape' | 'no-lesson' | 'malformed';

/** One closed 5m bar. A `decisive` bar (entry, MFE, MAE, exit, after a gap) is kept when the path is shortened. */
export interface TrackPoint {
    t: number;
    o: number;
    h: number;
    l: number;
    c: number;
    v?: number;
    decisive?: boolean;
}

/** A higher-timeframe reading. A missing field was not captured; it is never zero. */
export interface TrackedContextPoint {
    at: number;
    timeframe: '15m' | '1h' | '4h' | '1d';
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
    indicators?: Record<string, number>;
    funding?: number;
    openInterest?: number;
    spread?: number;
    news?: string[];
}

/** What the model knew when the plan was made, kept short. The full text is in the conversation. */
interface TrackedEntryContext {
    thesis: string;
    evidenceRefs: string[];
    model?: string;
    provider?: string;
    promptVersion?: string;
    /** The setup family. Signals have none, so `symbol|direction` is used for them. */
    family?: string;
    /** The run that made the plan, to credit its skills. */
    runId?: string;
    /** The skills in the prompt on that turn. */
    injectedSkills?: string[];
    /** A few of the inputs at entry. */
    snapshot?: Record<string, unknown>;
}

export interface TrackedExit {
    reason: ExitReason;
    /** The fill, after any gap. */
    price: number;
    /** Open time of the bar that decided the exit. */
    at: number;
    sameCandle: SameCandleResolution;
    /** One bar touched both levels and no complete 1m series could order them, so the stop was counted. */
    ambiguous: boolean;
    /** The bar opened past the level: a stop fills worse, a target better. */
    gapAtOpen: boolean;
    barsRead: number;
    /** Gross R before costs. Null when it cannot be measured. */
    realizedR: number | null;
    /** Round-trip cost in R. Null when it is not known. */
    costR: number | null;
    /** `realizedR` minus `costR`, or null. */
    netR: number | null;
    /** True when the cost includes assumed slippage. The fee-only cost model leaves it out. */
    slippageModeled: boolean;
}

export interface TrackedPosition {
    id: string;
    source: TrackedSource;
    /** The signal's id or the journal trade's id. */
    sourceId: string;
    symbol: string;
    direction: TrackedDirection;
    entry: number;
    stop: number;
    /** One target for a signal, one or more for a journal trade. */
    targets: number[];
    expiresAt?: number;
    /** Planned size, for journal trades only. */
    size?: number;
    leverage?: number;
    plannedRiskUsd?: number;
    plannedNotionalUsd?: number;
    status: TrackedStatus;
    /** When the decision was made, not when this record was written. */
    openedAt: number;
    closedAt?: number;
    /** Open time of the bar that filled the entry. */
    entryBarTime?: number;
    /** True when the trader confirmed the entry. False while a plan or signal waits for its price. */
    entryConfirmed: boolean;
    /** The entry bar's high or low may come from before the fill. */
    entryBarAmbiguous?: boolean;
    entryContext: TrackedEntryContext;
    cursor: {
        lastClosedBarTime: number;
        timeframe: '5m';
    };
    /** Best move in R, 0 or more. Null means not measured. */
    mfeR: number | null;
    /** Worst move in R, 0 or less. Null means not measured. */
    maeR: number | null;
    mfePrice: number | null;
    maePrice: number | null;
    mfeAt: number | null;
    maeAt: number | null;
    /** Closed bars read so far. */
    barsRead: number;
    /** Open times of missing 5m bars, up to a cap. */
    gaps: number[];
    /** False when the bars start after the entry window, so the exit cannot be read from them. */
    tapeCoversWindow: boolean;
    /** The path, up to `TRACKED_TIMELINE_MAX_POINTS`, decisive bars first. */
    timeline: TrackPoint[];
    timelineDownsampled: boolean;
    timelinePointsDropped: number;
    /** Up to `TRACKED_CONTEXT_MAX_POINTS` readings. */
    context: TrackedContextPoint[];
    contextDownsampled: boolean;
    exit?: TrackedExit;
    /** When the journal row got its result. The post-mortem waits for this, so the two always agree. */
    journalSettledAt?: number;
    diagnosisId?: string;
    skillIds?: string[];
    /** A disagreement with the journal or the signal ledger, or why the plan was refused. */
    discrepancy?: string;
    /** True for a paper trade. */
    simulated?: boolean;
    /** The fees, spread and slippage assumed for a paper trade. */
    fillAssumptions?: import('./analysis').PaperFillAssumptions;
    version: 1;
}

/** What the journal says about a tracked row. Null means the row does not exist. */
export interface JournalOutcomeSnapshot {
    outcome: 'PENDING' | 'WIN' | 'LOSS' | 'ENTRY_NOT_HIT' | 'SKIPPED';
    resolvedAt?: string;
}

/** The result the tracker gives to a journal row. */
export interface JournalSettlement {
    outcome: 'WIN' | 'LOSS';
    exitPrice?: number;
    exitAt?: number;
    /** ISO time when the exit bar closed. */
    resolvedAt: string;
    realizedR?: number;
    costR?: number;
    netR?: number;
    /** Raw price percent; the journal applies leverage. */
    excursions?: { maePercent: number; mfePercent: number };
    /** What was known at entry and what happened after it. */
    resolutionRecord?: import('./trade').TradeResolutionRecord;
}

/** The model's answer. `noLesson` means the trade teaches nothing. */
interface TrackedDiagnosisAnswer {
    outcome: DiagnosisOutcome;
    whatHappened: string;
    rootCause: string;
    whatShouldHaveBeenDone: string;
    primaryChange: DiagnosisChange;
    lesson: string;
    when: string;
    action: string;
    confidence: number;
    evidenceRefs?: string[];
    noLesson?: boolean;
}

/** A stored post-mortem: the answer and where it came from. */
export interface TrackedDiagnosis extends TrackedDiagnosisAnswer {
    id: string;
    tradeId: string;
    source: TrackedSource;
    /** The outcome the model claimed. `outcome` is the measured one and always wins. */
    modelOutcome?: DiagnosisOutcome;
    evidenceCount: number;
    model?: string;
    provider?: string;
    promptVersion?: string;
    /** Hash of the exact text the model read. */
    packetHash?: string;
    createdAt: string;
    /** True when the record has gaps or the model disagreed with the measured outcome. */
    tentative: boolean;
    /** Set when there is no lesson, with the reason. */
    refusal?: DiagnosisRefusal;
}

/** One trade waiting for its post-mortem. */
export interface DiagnosisQueueItem {
    id: string;
    tradeId: string;
    /** Missing on older rows. Used when the position itself is gone. */
    source?: TrackedSource;
    queuedAt: number;
    attempts: number;
    status: 'pending' | 'running' | 'done' | 'failed';
    lastError?: string;
    startedAt?: number;
    finishedAt?: number;
}

/** A closed trade as the independence rule sees it. */
export interface TrackedOutcomeWindow {
    id: string;
    /** The setup family, or `symbol|direction` when there is none. */
    setupKey: string;
    openedAt: number;
    closedAt: number;
}

/** One closed trade counted as evidence for a skill, already in the skill ledger's units. */
export interface DiagnosisSkillEvidence {
    tradeId: string;
    outcome: 'win' | 'loss';
    grossR?: number;
    netR?: number;
    stopDistancePct?: number;
    at: string;
    setup: {
        coin?: string;
        direction?: 'Long' | 'Short';
        family?: string;
        regime?: string;
    };
}

/** Most points stored on one path. */
export const TRACKED_TIMELINE_MAX_POINTS = 240;

/** Most higher-timeframe readings stored on one position. */
export const TRACKED_CONTEXT_MAX_POINTS = 60;

/** Finished positions kept in the store. Open ones are always kept. */
export const TRACKED_MAX_CLOSED_POSITIONS = 100;

