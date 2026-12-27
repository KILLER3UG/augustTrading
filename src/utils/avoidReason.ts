import { TradeAnalysis } from '../types';
import { parsePrice } from './analysisUtils';
import { fmtRiskReward, plannedRiskReward } from './riskReward';

/** Why a setup became "Avoid", and what would make it valid. */

interface AvoidReasonItem {
    text: string;
    tone: 'blocked' | 'warning';
}

interface AvoidBasis {
    /** The trade can't be taken, whatever the rest says. */
    hard: AvoidReasonItem[];
    /** The trade can still be watched, with less confidence. */
    downgrades: AvoidReasonItem[];
}

/** Fixed risk rules, no opinions. */
const HARD_WARNING_PATTERN = /HARD VALIDATION|GATE VETO|HARD BLOCK|UNGROUNDED|insufficient data|below 1:1|below required minimum|no measurable risk/i;

const cleanWarning = (text: string): string =>
    text.replace(/^\s+/, '').replace(/^⚠️\s*/u, '').replace(/^🚫\s*/u, '').trim();

/** The stated ratio, else worked out from the entry, the stop and the nearest target. */
const resolveRatio = (analysis: Pick<TradeAnalysis, 'rrRatio' | 'entryPoints' | 'stopLoss' | 'takeProfit'>): number | undefined => {
    if (typeof analysis.rrRatio === 'number' && Number.isFinite(analysis.rrRatio)) return analysis.rrRatio;
    const parse = (value?: string): number | undefined => {
        const n = parsePrice(value ?? '');
        return Number.isFinite(n) ? n : undefined;
    };
    const entry = parse(analysis.entryPoints?.[0]?.price);
    const sl = parse(analysis.stopLoss);
    if (entry === undefined || sl === undefined) return undefined;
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

    const seen = new Set<string>();
    const unique = (items: AvoidReasonItem[]): AvoidReasonItem[] =>
        items.filter(item => {
            if (seen.has(item.text)) return false;
            seen.add(item.text);
            return true;
        });
    return { hard: unique(hard), downgrades: unique(downgrades) };
};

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

/** How the confidence changed from the first value to the last. */
export const buildConfidenceTimeline = (
    analysis: Pick<TradeAnalysis, 'confidence' | 'originalConfidence' | 'gateResult' | 'validationWarnings'>,
): ConfidenceStep[] => {
    const steps: ConfidenceStep[] = [];
    // Without a change there is nothing to show.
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
    /** The card already shows that line below. */
    skipInvalidationSource?: boolean;
}

/**
 * What has to happen before the setup is valid: the suggested trigger, else the invalidation, the check's note or a
 * warning to wait.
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
