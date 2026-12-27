/**
 * The last lesson recorded on a coin, added to the next question about that coin. It is marked as reference
 * only, so it never works as a rule or a veto. Refused post-mortems have no lesson and are skipped. If the store
 * cannot be read, the section is left out.
 */

import type { TrackedDiagnosis, TrackedPosition } from '../../types/tracking';
import { getActiveUsername } from '../../utils/activeUser';
import { readDiagnoses, readTrackedPositions } from './positionStore';

export interface DiagnosisBrief {
    outcome: TrackedDiagnosis['outcome'];
    primaryChange: string;
    /** The lesson and its trigger, shortened to one line each. */
    lesson: string;
    when: string;
    at: string;
}

const clip = (text: string, max: number): string => {
    const trimmed = text.trim().replace(/\s+/g, ' ');
    return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

/** The newest lesson for one coin, or null. */
export const latestDiagnosisBrief = (
    diagnoses: readonly TrackedDiagnosis[],
    positions: readonly TrackedPosition[],
    symbol: string,
): DiagnosisBrief | null => {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return null;
    const byId = new Map(positions.map(position => [position.id, position]));
    const mine = diagnoses
        .filter(d => !d.refusal && byId.get(d.tradeId)?.symbol.toUpperCase() === sym)
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    const latest = mine[0];
    if (!latest) return null;
    return {
        outcome: latest.outcome,
        primaryChange: latest.primaryChange,
        lesson: clip(latest.lesson, 160),
        when: clip(latest.when, 100),
        at: latest.createdAt,
    };
};

/** The prompt section for a coin's last lesson, or '' when there is none. */
export const diagnosisBriefBlock = async (symbol: string): Promise<string> => {
    const sym = (symbol || '').trim().toUpperCase();
    if (!sym) return '';
    try {
        const user = getActiveUsername();
        const [diagRead, posRead] = await Promise.all([readDiagnoses(user), readTrackedPositions(user)]);
        if (!diagRead.ok || !posRead.ok) return '';
        const brief = latestDiagnosisBrief(diagRead.value, posRead.value, sym);
        if (!brief) return '';
        return [
            `## Post-mortem context — the last recorded lesson on ${sym} (REFERENCE ONLY: adopt it, improve it, or reject it in your own read; never a rule, a veto or a confidence cap)`,
            `- Outcome: ${brief.outcome} · diagnosed ${brief.at}`,
            `- What changed: ${brief.primaryChange}`,
            `- Lesson: ${brief.lesson}`,
            brief.when ? `- Applies when: ${brief.when}` : '',
        ].filter(Boolean).join('\n');
    } catch {
        return '';
    }
};
