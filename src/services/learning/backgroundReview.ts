/**
 * Looks at a chat turn after it is finished and saves what the trader corrected, or a setup worth reusing. It works on the
 * words alone, without a model, and can only write memories and skills. Do not wait for it while an answer is streaming.
 */

import { formatAutopsyForPrompt } from './executionAutopsy/autopsyFindings';
import type { ExecutionAutopsyReport } from './executionAutopsy/autopsyReport';

export const BACKGROUND_REVIEW_MIN_TOOL_CALLS = 4;

/** The trader is correcting August. A bare "no" does not count, because it can be the answer to a question. */
export const CORRECTION_CUE_RE =
    /(?:\bno,\s*|\bremember[:,]\s*|\b(?:not\s+quite|that'?s\s+(?:wrong|incorrect|not\s+what)|wrong|incorrect|don'?t|do\s+not|stop\s+(?:doing|saving|writing|adding)|i\s+(?:said|told\s+you|already\s+said)|as\s+i\s+said|correction|mistake|instead|too\s+(?:verbose|long|short|wordy)|be\s+(?:brief|concise))\b)/i;

export type BackgroundReviewSignal =
    | 'style_or_risk_correction'
    | 'workflow_correction'
    | 'reusable_setup'
    | 'skill_gap';

export interface BackgroundReviewInput {
    toolCallCount: number;
    userMessage: string;
    assistantMessage?: string;
    /** The skills the model had read. */
    skillsUsed?: string[];
    enabled: boolean;
    /** Saved with a new skill. */
    sourceSessionId?: string;
    nowMs?: number;
    /** What the closed trades say about the trader's execution. Its findings are saved as a memory. */
    autopsy?: ExecutionAutopsyReport;
}

export interface DetectedSignal {
    signal: BackgroundReviewSignal;
    evidence: string;
}

/** A turn is worth a look when it used several tools, or when the trader corrected something. */
export const shouldRunBackgroundReview = (input: BackgroundReviewInput): boolean => {
    if (!input?.enabled) return false;
    if (Number.isFinite(input.toolCallCount) && input.toolCallCount >= BACKGROUND_REVIEW_MIN_TOOL_CALLS) return true;
    return CORRECTION_CUE_RE.test(input.userMessage ?? '');
};

const STYLE_RISK_RE = /\b(risk|leverage|sizing|size|position|verbose|brief|concise|format|style|tone|shorter|longer|wording)\b/i;
const WORKFLOW_RE = /\b(order|workflow|process|step|sequence|first|then|before|after|instead|procedure|should\s+have\s+called|wrong\s+tool)\b/i;
const SETUP_SHAPE_RE = /\b(entry|stop(?:\s*loss)?|take\s*profit|target|invalidation|setup|playbook|checklist)\b/gi;

export const detectLearningSignals = (input: BackgroundReviewInput): DetectedSignal[] => {
    const out: DetectedSignal[] = [];
    const user = input.userMessage ?? '';
    const correction = CORRECTION_CUE_RE.test(user);
    if (correction && STYLE_RISK_RE.test(user)) {
        out.push({ signal: 'style_or_risk_correction', evidence: `correction cue + risk/style vocabulary in: "${user.slice(0, 160)}"` });
    }
    if (correction && WORKFLOW_RE.test(user)) {
        out.push({ signal: 'workflow_correction', evidence: `correction cue + workflow vocabulary in: "${user.slice(0, 160)}"` });
    }
    const assistant = input.assistantMessage ?? '';
    const setupHits = assistant.match(SETUP_SHAPE_RE)?.length ?? 0;
    const stepCues = (assistant.match(/\b(?:1\.|2\.|3\.|first|then|next|finally)\b/gi) ?? []).length;
    if (setupHits >= 3 && stepCues >= 2) {
        out.push({ signal: 'reusable_setup', evidence: `answer carries ${setupHits} plan elements across ${stepCues} ordered steps — candidate playbook` });
    }
    if ((input.skillsUsed?.length ?? 0) > 0 && correction) {
        out.push({ signal: 'skill_gap', evidence: `loaded skill(s) ${input.skillsUsed!.join(', ')} and the trader still corrected the turn` });
    }
    return out;
};

export const BACKGROUND_REVIEW_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['memory', 'skill_manage']);

export interface BackgroundReviewEmission {
    tool: string;
    args: Record<string, unknown>;
    undoSnapshot?: unknown;
}

export interface BackgroundReviewReceipt {
    ran: boolean;
    trigger: 'tool_calls' | 'correction_cue' | 'both' | 'disabled' | 'not_substantive';
    signals: DetectedSignal[];
    emissions: BackgroundReviewEmission[];
    refused: Array<{ tool: string; reason: string }>;
    notes: string[];
}

export interface BackgroundReviewDeps {
    /** Saves one suggestion. Called only for the allowed tools. */
    emit: (emission: BackgroundReviewEmission) => Promise<{ ok: boolean; undoSnapshot?: unknown; error?: string }>;
    nowMs?: number;
}

const memoryArgsFor = (signal: DetectedSignal, input: BackgroundReviewInput): Record<string, unknown> | null => {
    const day = new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 10);
    const cue = (input.userMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    switch (signal.signal) {
        case 'style_or_risk_correction':
            return {
                target: 'user',
                operations: [{ action: 'add', content: `Style/risk correction (${day}): the trader corrected how I framed or sized a read — "${cue}". Apply this framing from now on.` }],
            };
        case 'workflow_correction':
            return {
                target: 'memory',
                operations: [{ action: 'add', content: `Workflow correction (${day}): "${cue}". Follow the trader's stated order of operations next time.` }],
            };
        case 'skill_gap':
            return {
                target: 'memory',
                operations: [{ action: 'add', content: `Skill gap (${day}): the loaded skill did not prevent this correction — "${cue}". Check the matching skill before answering a similar question.` }],
            };
        default:
            return null;
    }
};

/** Always returns what it did, also when that is nothing. It does not throw when a suggestion is refused. */
export const runBackgroundReview = async (
    input: BackgroundReviewInput,
    deps: BackgroundReviewDeps,
): Promise<BackgroundReviewReceipt> => {
    const toolSubstantive = Number.isFinite(input.toolCallCount) && input.toolCallCount >= BACKGROUND_REVIEW_MIN_TOOL_CALLS;
    const cue = CORRECTION_CUE_RE.test(input.userMessage ?? '');
    const trigger: BackgroundReviewReceipt['trigger'] =
        !input.enabled ? 'disabled'
            : toolSubstantive && cue ? 'both'
                : toolSubstantive ? 'tool_calls'
                    : cue ? 'correction_cue'
                        : 'not_substantive';
    if (trigger === 'disabled' || trigger === 'not_substantive') {
        return { ran: false, trigger, signals: [], emissions: [], refused: [], notes: [] };
    }
    const signals = detectLearningSignals(input);
    const hasAutopsy = Boolean(input.autopsy?.sufficientSample && input.autopsy.findings.length > 0);
    if (signals.length === 0 && !hasAutopsy) {
        return { ran: true, trigger, signals: [], emissions: [], refused: [], notes: ['No learning signal in this turn — nothing written.'] };
    }
    const emissions: BackgroundReviewEmission[] = [];
    const refused: BackgroundReviewReceipt['refused'] = [];
    const notes: string[] = [];
    if (hasAutopsy && input.autopsy) {
        const verdict = await applyEmission(
            {
                tool: 'memory',
                args: {
                    target: 'memory',
                    operations: [{ action: 'add', content: formatAutopsyForPrompt(input.autopsy) }],
                },
            },
            deps,
            emissions,
            refused,
        );
        if (verdict) notes.push('Recorded execution autopsy finding to MEMORY.md.');
    }
    for (const signal of signals) {
        if (signal.signal === 'reusable_setup') {
            // Seen once, so it becomes a skill on trial, not a rule.
            const emission: BackgroundReviewEmission = {
                tool: 'skill_manage',
                args: {
                    action: 'create',
                    slug: `reusable-setup-${new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 10)}`,
                    name: 'Reusable setup (background review)',
                    description: `Emerging multi-step setup observed on ${new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 10)} — probation until the ledger verifies it.`,
                    source_session_id: input.sourceSessionId,
                    body: [
                        '## When to Use',
                        'When the same multi-step setup shape reappears and the trader engages with it.',
                        '',
                        '## Procedure',
                        input.assistantMessage?.slice(0, 1200) || '(answer text unavailable)',
                        '',
                        '## Pitfalls',
                        'Authored by the background review from ONE observation — verify against the live tape before relying on it.',
                        '',
                        '## Verification',
                        'Confirm the entry/stop/target geometry against get_chart_view and the setup base rate before acting.',
                    ].join('\n'),
                },
            };
            const verdict = await applyEmission(emission, deps, emissions, refused);
            if (verdict) notes.push('Reusable setup captured as a PROBATION skill (never auto-verified).');
            continue;
        }
        const args = memoryArgsFor(signal, input);
        if (!args) continue;
        await applyEmission({ tool: 'memory', args }, deps, emissions, refused);
    }
    return { ran: true, trigger, signals, emissions, refused, notes };
};

const applyEmission = async (
    emission: BackgroundReviewEmission,
    deps: BackgroundReviewDeps,
    emissions: BackgroundReviewEmission[],
    refused: BackgroundReviewReceipt['refused'],
): Promise<boolean> => {
    if (!BACKGROUND_REVIEW_ALLOWED_TOOLS.has(emission.tool)) {
        refused.push({ tool: emission.tool, reason: 'not in the background-review allow-list (memory | skill_manage only).' });
        return false;
    }
    try {
        const result = await deps.emit(emission);
        if (result.ok) {
            emissions.push({ ...emission, undoSnapshot: result.undoSnapshot });
            return true;
        }
        refused.push({ tool: emission.tool, reason: result.error ?? 'the emitter refused the write.' });
        return false;
    } catch (e) {
        refused.push({ tool: emission.tool, reason: e instanceof Error ? e.message : String(e) });
        return false;
    }
};
