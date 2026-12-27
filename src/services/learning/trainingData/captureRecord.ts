/** One recorded chat turn: what the trader asked, what the model knew, and what it decided. */
import type { ToolAction } from '../../../types/message';
import type { CapturedEvidence } from './decisionEvidence';
import type { CapturedToolStep } from './redactSecrets';

/** What the market looked like when the decision was made. */
export interface DecisionSnapshot {
    regimeId: string | null;
    regimeText: string | null;
    atr: number | null;
    atrTf: string | null;
    prevDayHigh: number | null;
    prevDayLow: number | null;
    sessionVwap: number | null;
    capturedAt: string;
}

export interface TrainingCaptureRecord {
    v: 1;
    at: string;
    kind: 'turn';
    surface: 'dock' | 'chat';
    symbol: string | null;
    model: { provider: string; model: string } | null;
    effort: string | null;
    /** The trader's last message. */
    userText: string;
    /** The model's visible answer. */
    finalText: string;
    reasoning: string;
    /** One line per tool call and result. */
    toolEvents: string[];
    /** The tool calls as data, secrets removed. */
    toolTrajectory?: CapturedToolStep[];
    /** The market snapshots the decision was built on. Absent when there were none. */
    evidence?: CapturedEvidence[];
    actions: ToolAction[];
    /** The plan this turn made, if any. The trade's result is matched to the turn by this id. */
    planId: string | null;
    /** The playbook behind the plan, when it was a verified one. */
    playbookId: string | null;
    snapshot: DecisionSnapshot | null;
    /** True when a text was too long and got cut. */
    truncated: boolean;
}
