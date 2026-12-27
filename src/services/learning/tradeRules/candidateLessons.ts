/** Lessons from trade reviews, one per pattern. A lesson gathers trades here until there are enough to propose a rule. */

import type { LoggedTrade } from '../../../types/trade';
import { getActiveUsername } from '../../../utils/activeUser';
import { readAllRules, type ActiveTradingRule } from './activeRules';
import type { ReviewQuadrant } from './quadrant';

export interface CandidateLesson {
    id: string;
    patternKey: string;
    lesson: string;
    when: string;
    action: string;
    direction: 'tighten' | 'loosen';
    quadrant: ReviewQuadrant;
    knowableAtEntry: string[];
    visibleOnlyAfterResolution: string[];
    tradeIds: string[];
    createdAt: string;
    updatedAt: string;
    promotedRuleId?: string;
}

const lessonsKey = (username: string): string => `candidate_lessons_v1_${username}`;

/** By pattern. Filled when lessons are read or recorded, not when the app starts. */
const lessons = new Map<string, CandidateLesson>();

export const patternKeyOf = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, '-');

export const readCandidateLessons = (username = getActiveUsername()): CandidateLesson[] => {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(lessonsKey(username)) ?? '[]');
        if (!Array.isArray(saved)) return [];
        for (const lesson of saved as CandidateLesson[]) lessons.set(patternKeyOf(lesson.patternKey), lesson);
        return saved as CandidateLesson[];
    } catch {
        return [];
    }
};

/** Records a lesson from one trade. When its pattern is known already, only the trade is added to that lesson. */
export const recordCandidateLesson = ({ trade, username = getActiveUsername(), ...lesson }:
    Omit<CandidateLesson, 'id' | 'tradeIds' | 'createdAt' | 'updatedAt' | 'promotedRuleId'> & { trade: LoggedTrade; username?: string },
): CandidateLesson => {
    const patternKey = patternKeyOf(lesson.patternKey);
    const now = new Date().toISOString();
    const known = lessons.get(patternKey);
    const candidate: CandidateLesson = known
        ? { ...known, tradeIds: [...new Set([...known.tradeIds, trade.id])], updatedAt: now }
        : {
            id: `cand-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            ...lesson,
            patternKey,
            tradeIds: [trade.id],
            createdAt: now,
            updatedAt: now,
        };
    lessons.set(patternKey, candidate);
    try {
        localStorage.setItem(lessonsKey(username), JSON.stringify([...lessons.values()]));
    } catch { /* storage is full or blocked: the lesson is kept until a restart */ }
    return candidate;
};

/** The lessons and rules that a trade contributed to, for its page in the journal. */
export const learningFedByTrade = (
    tradeId: string, username = getActiveUsername(),
): { lessons: CandidateLesson[]; rules: ActiveTradingRule[] } => {
    const fed = readCandidateLessons(username).filter(l => l.tradeIds.includes(tradeId));
    const promoted = new Set(fed.map(l => l.promotedRuleId));
    return { lessons: fed, rules: readAllRules(username).filter(r => promoted.has(r.id) || r.tradeIds.includes(tradeId)) };
};

export const clearCandidateLessonsForTests = (): void => lessons.clear();
