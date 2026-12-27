/** What August's own reviews found: the notes, the lessons, and when each review last ran. */
import { getActiveUsername } from '../../../utils/activeUser';

export type ReviewKind = 'daily' | 'weekly';

export interface MarketLesson {
    situation: string;
    lesson: string;
    n: number;
    worked: number;
    avgR: number | null;
    at: number;
    kind: ReviewKind;
}

export interface ReviewEntry {
    at: number;
    kind: ReviewKind;
    note: string;
    lessons: number;
    /** Ids of the rules it started. */
    rules: string[];
    retired: string[];
    /** What the model proposed and code refused, with the reason. */
    dropped: string[];
}

export interface ReviewEnvelope {
    v: 1;
    lastDailyAt: number;
    lastWeeklyAt: number;
    /** The last try, even a failed one, so a failure is not repeated every few minutes. */
    lastAttemptAt: number;
    reviews: ReviewEntry[];
    lessons: MarketLesson[];
}

const REVIEWS_CAP = 30;
const LESSONS_CAP = 40;

const deskReviewKey = (user: string): string => `desk_review_v1:${(user || 'default').trim() || 'default'}`;

const emptyEnvelope = (): ReviewEnvelope => ({ v: 1, lastDailyAt: 0, lastWeeklyAt: 0, lastAttemptAt: 0, reviews: [], lessons: [] });

export const readDeskReview = (user: string = getActiveUsername()): ReviewEnvelope => {
    try {
        const raw = globalThis.localStorage?.getItem(deskReviewKey(user));
        if (!raw) return emptyEnvelope();
        const p = JSON.parse(raw) as Partial<ReviewEnvelope>;
        return {
            v: 1,
            lastDailyAt: typeof p.lastDailyAt === 'number' ? p.lastDailyAt : 0,
            lastWeeklyAt: typeof p.lastWeeklyAt === 'number' ? p.lastWeeklyAt : 0,
            lastAttemptAt: typeof p.lastAttemptAt === 'number' ? p.lastAttemptAt : 0,
            reviews: Array.isArray(p.reviews) ? p.reviews : [],
            lessons: Array.isArray(p.lessons) ? p.lessons : [],
        };
    } catch {
        return emptyEnvelope();
    }
};

export const writeDeskReview = (env: ReviewEnvelope, user: string): boolean => {
    try {
        globalThis.localStorage?.setItem(deskReviewKey(user), JSON.stringify({
            ...env,
            reviews: env.reviews.slice(0, REVIEWS_CAP),
            lessons: env.lessons.slice(0, LESSONS_CAP),
        }));
        return true;
    } catch {
        return false;
    }
};
