/** What the trade autopsy reports, and the limits it uses. */
import type { LossBehavior } from './lossBehavior';

/** With fewer trades nothing is claimed, neither overall nor about one group of trades. */
export const AUTOPSY_MIN_SAMPLE = 5;
export const MFE_GIVEBACK_PEAK_R = 1.5;
export const MFE_GIVEBACK_EXIT_MAX_R = 0.2;
export const IMMEDIATE_STOP_MFE_MAX_R = 0.3;

/** The trades of one regime, session or playbook. */
export interface AutopsyBucketStat {
    key: string;
    sample: number;
    wins: number;
    losses: number;
    winRate: number;
    expectancyR: number;
    flaggedLeak: boolean;
}

/** How many of the trades where a leak was possible had it. */
export interface LeakCount {
    eligible: number;
    count: number;
    rate: number | null;
    flagged: boolean;
}

export interface ExecutionAutopsyReport {
    sampleCount: number;
    sufficientSample: boolean;
    refusalReason: string | null;
    /** Trades that were well in profit and closed with almost nothing. */
    mfeGiveback: LeakCount;
    /** Losing trades that never moved the right way. */
    immediateStopOut: LeakCount;
    efficiency: {
        avgOutcomeR: number | null;
        avgMfeR: number | null;
        avgMaeR: number | null;
        avgHoldMinutes: number | null;
        /** The average result as a share of the average best point. */
        captureEfficiency: number | null;
    };
    byRegime: AutopsyBucketStat[];
    bySession: AutopsyBucketStat[];
    byPlaybook: AutopsyBucketStat[];
    behavioral: LossBehavior;
    /** The leaks in words, for the prompt and the screen. */
    findings: string[];
}
