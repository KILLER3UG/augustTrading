/** What is stored about a proposed change to the risk rules of the prompt. "Session" means one day in UTC. */

/** The only prompt that this may change: the rules for entry, stop and size. Adding another is a product decision. */
export const TARGET_PROMPT_ID = 'analysis.risk_rules';

/** Trades that must end after an approval before it is judged. An entry that was never reached doesn't count. */
export const HOLDOUT_MIN_FILLS = 6;

/** The same number again, but trades that overlap in time count as fewer, because they rode the same move. */
export const MIN_HOLDOUT_SAMPLE = 6;

export type MistakeKind =
    | 'entry-slippage' | 'stop-gap' | 'stop-swept'
    | 'regime-trap' | 'schema-gap' | 'recipe-blindspot';

export interface MistakeEvidence {
    id: string;
    source: 'signal' | 'journal';
    /** What was measured, for the card. */
    fact: string;
    outcome: 'LOSS' | 'loss';
    at: number;
}

interface HitRate {
    /** 0 to 1, or null without a finished trade. */
    hitRate: number | null;
    samples: number;
}

export interface HoldoutResult {
    fills: number;
    won: number;
    lost: number;
    expired: number;
    hitRate: number | null;
    /** `rawN` counts the trades. `nEffective` counts overlapping trades as fewer. */
    uniqueness?: { rawN: number; nEffective: number };
}

/** An approved version, and how the trades after it did against those before. */
export interface PromptVersion {
    /** The proposal's id. */
    id: string;
    promptId: string;
    /** The full text, for going back to it. */
    text: string;
    kind: MistakeKind;
    approvedAt: string;
    ledgerId: string;
    baseline: HitRate;
    holdout: HoldoutResult | null;
    /** The change of the win rate in percentage points. Null until there are enough trades. */
    deltaPp: number | null;
    status: 'measuring' | 'graded' | 'reverted';
}

export interface PromptRevision {
    id: string;
    status: 'pending' | 'approved' | 'dismissed' | 'revert-recommended';
    kind: MistakeKind;
    promptId: string;
    before: string;
    after: string;
    /** For the trader, with the evidence. */
    reason: string;
    evidence: MistakeEvidence[];
    createdAt: string;
    baseline: HitRate;
    /** The row in the ledger, for undoing it. */
    ledgerId?: string;
    approvedAt?: string;
    holdout?: HoldoutResult;
    /** Why the card advises to undo it. */
    revertReason?: string;
    /** What the evidence looks like, for the card. Older proposals don't have it. */
    diagnosis?: {
        sessions: number;
        fills: number;
        won: number;
        lost: number;
        kindCounts: Partial<Record<MistakeKind, number>>;
        sessionSpread: string[];
    };
}

export interface PromptRevisionState {
    lastPassAt: string;
    /** One at a time. */
    proposal?: PromptRevision;
    /** The decided ones, newest last. */
    history?: Array<{
        id: string;
        status: 'approved' | 'dismissed' | 'revert-recommended';
        decidedAt: string;
        kind: MistakeKind;
        ledgerId?: string;
    }>;
    /** Approved versions to go back to, newest last. */
    parentPool?: PromptVersion[];
}
