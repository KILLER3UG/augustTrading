import { TradeAnalysis } from '../types';
import { parsePrice } from './analysisUtils';
import { fmtRiskReward, plannedRiskReward } from './riskReward';

/**
 * Decision-quality helpers: explain WHY a setup became Avoid, distinguish
 * hard blockers (untradeable on its own) from confidence downgrades (still a
 * valid watch), and derive the trigger that would make the setup valid.
 * All pure — the pipeline, the card, and the tests share these.
 */

interface AvoidReasonItem {
    text: string;
    tone: 'blocked' | 'warning';
}

interface AvoidBasis {
    /** The setup is untradeable on its own (gate fail, ungrounded levels, …). */
    hard: AvoidReasonItem[];
    /** The setup is still a valid Low/Medium watch, just discounted. */
    downgrades: AvoidReasonItem[];
}

/** Hard blockers are deterministic risk rules — not opinion. */
const HARD_WARNING_PATTERN = /HARD VALIDATION|GATE VETO|HARD BLOCK|UNGROUNDED|insufficient data|below 1:1|below required minimum|no measurable risk/i;

const cleanWarning = (text: string): string =>
    text.replace(/^\s+/, '').replace(/^⚠️\s*/u, '').replace(/^🚫\s*/u, '').trim();

/** R:R from the declared value, falling back to entry/SL and the NEAREST target. */
const resolveRatio = (analysis: Pick<TradeAnalysis, 'rrRatio' | 'entryPoints' | 'stopLoss' | 'takeProfit'>): number | undefined => {
    if (typeof analysis.rrRatio === 'number' && Number.isFinite(analysis.rrRatio)) return analysis.rrRatio;
    const parse = (value?: string): number | undefined => {
        // Canonical parser (utils/analysisUtils): NaN for non-numeric, so a
        // missing level yields undefined (the old Number('') === 0 path let a
        // missing entry read as 0 and skew the risk distance).
        const n = parsePrice(value ?? '');
        return Number.isFinite(n) ? n : undefined;
    };
    const entry = parse(analysis.entryPoints?.[0]?.price);
    const sl = parse(analysis.stopLoss);
    if (entry === undefined || sl === undefined) return undefined;
    // Nearest target to entry, not takeProfit by ARRAY ORDER — the single
    // planned-R:R definition in utils/riskReward. A model that lists its
    // targets out of order used to make this report the farthest target as the
    // nearest, so the floor check below passed a plan the card called 1:4.
    const ratio = plannedRiskReward({
        entry,
        stopLoss: sl,
        takeProfits: (analysis.takeProfit ?? []).map(tp => parse(tp.price) ?? null),
    });
    return ratio > 0 ? ratio : undefined;
};

export const classifyAvoidBasis = (
    analysis: Pick<TradeAnalysis, 'riskVeto' | 'validationWarnings' | 'gateResult' | 'rrRatio' | 'entryPoints' | 'stopLoss' | 'takeProfit'>,
): AvoidBasis => {
    const hard: AvoidReasonItem[] = [];
    const downgrades: AvoidReasonItem[] = [];

    if (analysis.riskVeto) hard.push({ text: analysis.riskVeto, tone: 'blocked' });
    const gateFailed = analysis.gateResult && analysis.gateResult.passed === false;
    if (gateFailed && !analysis.riskVeto) {
        hard.push({ text: 'Validation gate blocked this setup (insufficient or contradictory data).', tone: 'blocked' });
    }

    for (const warning of analysis.validationWarnings ?? []) {
        const item: AvoidReasonItem = { text: cleanWarning(warning), tone: 'blocked' };
        if (HARD_WARNING_PATTERN.test(warning)) hard.push(item);
        else downgrades.push({ ...item, tone: 'warning' });
    }

    const rr = resolveRatio(analysis);
    if (typeof rr === 'number' && rr < 1) {
        hard.push({ text: `R:R ${fmtRiskReward(rr, 2)} is below the 1:1 viability floor.`, tone: 'blocked' });
    }

    const gate = analysis.gateResult;
    if (gate && gate.passed !== false) {
        if (typeof gate.confidenceCap === 'number' && gate.confidenceCap < 1) {
            downgrades.push({ text: `Pattern gate capped conviction at ${Math.round(gate.confidenceCap * 100)}%.`, tone: 'warning' });
        }
        const penalties = gate.penalties;
        if (penalties) {
            if (penalties.htfConflict > 0) downgrades.push({ text: 'Higher-timeframe conflict penalty.', tone: 'warning' });
            if (penalties.dataIntegrity > 0) downgrades.push({ text: 'Incomplete or conflicting market data penalty.', tone: 'warning' });
            if (penalties.volumeContext > 0) downgrades.push({ text: 'Weak volume context penalty.', tone: 'warning' });
            if (penalties.patternMemory > 0) downgrades.push({ text: 'Similar losing setups in pattern memory.', tone: 'warning' });
        }
    }

    // De-duplicate without dropping the order (hard first, then downgrades).
    const seen = new Set<string>();
    const unique = (items: AvoidReasonItem[]): AvoidReasonItem[] =>
        items.filter(item => {
            if (seen.has(item.text)) return false;
            seen.add(item.text);
            return true;
        });
    return { hard: unique(hard), downgrades: unique(downgrades) };
};


/**
 * One weak rule (e.g. a single calibration warning) must not collapse a
 * valid Low/Medium setup into Avoid. Floor soft Avoids back to Low and
 * restore the direction that the pipeline neutralized. Model-declared Avoids
 * and hard blockers (gate fail, ungrounded levels, R:R < 1:1, hard
 * validation) stay Avoid. Returns true when the verdict was rescued.
 */

export interface ConfidenceStep {
    label: string;
    value: string;
    tone: 'neutral' | 'warning' | 'blocked' | 'good';
}

const STEP_LIMIT = 6;

const stepTone = (text: string): ConfidenceStep['tone'] =>
    HARD_WARNING_PATTERN.test(text) ? 'blocked' : 'warning';

const stepLabel = (warning: string): string => {
    const clean = cleanWarning(warning);
    const beforeColon = clean.split(':')[0]?.trim() ?? '';
    if (beforeColon && beforeColon.length <= 28 && /[A-Z]/.test(beforeColon)) return beforeColon;
    return `${clean.slice(0, 22)}${clean.length > 22 ? '…' : ''}`;
};

/** Ordered confidence-change steps: initial → gate cap → rules → final. */
export const buildConfidenceTimeline = (
    analysis: Pick<TradeAnalysis, 'confidence' | 'originalConfidence' | 'gateResult' | 'validationWarnings'>,
): ConfidenceStep[] => {
    const steps: ConfidenceStep[] = [];
    // An "Initial" step is only meaningful when the verdict actually moved —
    // a plain model verdict has nothing to walk through.
    const start = analysis.originalConfidence;
    if (start && start !== analysis.confidence) {
        steps.push({ label: 'Initial', value: start, tone: 'neutral' });
    }

    const gate = analysis.gateResult;
    if (gate && typeof gate.confidenceCap === 'number' && gate.confidenceCap < 1) {
        steps.push({ label: 'Gate cap', value: `${Math.round(gate.confidenceCap * 100)}% ceiling`, tone: 'warning' });
    }

    const warnings = (analysis.validationWarnings ?? []).filter(w => w.trim());
    const shown = warnings.slice(0, STEP_LIMIT);
    for (const warning of shown) {
        steps.push({ label: stepLabel(warning), value: cleanWarning(warning), tone: stepTone(warning) });
    }
    if (warnings.length > shown.length) {
        steps.push({ label: 'More rules', value: `+${warnings.length - shown.length} further warning${warnings.length - shown.length === 1 ? '' : 's'}`, tone: 'neutral' });
    }

    if (analysis.confidence) {
        steps.push({
            label: 'Final',
            value: analysis.confidence,
            tone: analysis.confidence === 'Avoid' ? 'blocked' : analysis.confidence === 'Low' ? 'warning' : 'good',
        });
    }
    return steps;
};

interface ConfirmationTrigger {
    text: string;
    level?: string;
}

interface ConfirmationTriggerOptions {
    /**
     * The card already renders the invalidation line right below the panel —
     * skip that source so the banner never echoes it a second time.
     */
    skipInvalidationSource?: boolean;
}

/**
 * The concrete condition that would make this setup valid — used by the
 * "wait for confirmation" banner instead of treating every uncertain setup
 * as an Avoid. Priority: suggested entry trigger, invalidation contract,
 * gate insight, then a wait-related validation warning.
 */
export const confirmationTrigger = (
    analysis: Pick<TradeAnalysis, 'entryTimingScore' | 'invalidationCriteria' | 'gateResult' | 'validationWarnings'>,
    options: ConfirmationTriggerOptions = {},
): ConfirmationTrigger | null => {
    const timing = analysis.entryTimingScore?.suggestedEntry;
    if (timing?.reason?.trim()) {
        return { text: timing.reason.trim(), level: timing.price !== undefined ? `${timing.price}` : undefined };
    }
    const invalidation = analysis.invalidationCriteria?.[0];
    if (!options.skipInvalidationSource && invalidation) {
        const condition = (invalidation.condition || invalidation.note || '').trim();
        if (condition) return { text: condition, level: invalidation.level };
    }
    const gateInsight = (analysis.gateResult?.insights ?? []).find(insight => /\b(when|once|until|wait|after|confirm)\b/i.test(insight));
    if (gateInsight?.trim()) return { text: gateInsight.trim() };
    const warning = (analysis.validationWarnings ?? []).find(w => /\b(wait|confirmation|confirm)\b/i.test(w));
    if (warning?.trim()) return { text: cleanWarning(warning).replace(/^[^:]*:\s*/, '') };
    return null;
};

/** Per-model realized accuracy lines for the calibration section. */
