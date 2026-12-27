/**
 * When a playbook gets revised: only when it loses money on average, and only once for the same evidence.
 *
 * A low hit rate is not enough. A playbook that wins 40% of its trades makes money when a win is +2R and a loss is -1R.
 */

export const SKILL_REVISE_MIN_FILLS = 5;

/** The part of a signal bucket these rules need. */
export interface SkillRevisionEvidence {
    fills: number;
    hitRate: number | null;
    /** The average result per trade, after costs. */
    expectancyR: number | null;
}

/** True for a bucket with enough trades and a negative average. Without a measured average there is no evidence. */
export const shouldReviseSkillBucket = (
    bucket: SkillRevisionEvidence,
    minFills: number = SKILL_REVISE_MIN_FILLS,
): boolean => {
    if (!(bucket.fills >= minFills)) return false;
    if (bucket.expectancyR === null || !Number.isFinite(bucket.expectancyR)) return false;
    return bucket.expectancyR < 0;
};

/** What was decided last time for one bucket: the playbook's version and the number of trades it had. */
export interface SkillRevisionMark {
    version: string;
    cases: number;
    at: number;
}

export type SkillRevisionState = Record<string, SkillRevisionMark>;

export const skillRevisionStateKey = (user: string): string => `skill_revision_state_v1:${user}`;

/** A damaged mark is dropped, and the others stay. */
export const parseSkillRevisionState = (raw: unknown): SkillRevisionState => {
    const out: SkillRevisionState = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const v = value as Record<string, unknown>;
        if (typeof v.version !== 'string' || typeof v.cases !== 'number' || !Number.isFinite(v.cases)) continue;
        if (typeof v.at !== 'number' || !Number.isFinite(v.at)) continue;
        out[key] = { version: v.version, cases: v.cases, at: v.at };
    }
    return out;
};

/** Due when the bucket has no mark, or since then the playbook changed or more trades were graded. */
export const skillRevisionDue = (
    state: SkillRevisionState,
    bucketKey: string,
    version: string,
    cases: number,
): boolean => {
    const mark = state[bucketKey];
    if (!mark) return true;
    return mark.version !== version || cases > mark.cases;
};

export const markSkillRevision = (
    state: SkillRevisionState,
    bucketKey: string,
    version: string,
    cases: number,
    at: number,
): SkillRevisionState => ({ ...state, [bucketKey]: { version, cases, at } });
