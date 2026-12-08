/**
 * skillRevisionCore — the pure rules behind the maintenance pass's ONE skill
 * revision.
 *
 * WHY. The pass used to pick its victim by raw hit rate. A playbook that hits
 * 40% but makes +2R on wins and -1R on losses is a positive-expectancy
 * procedure (+0.20R per fill), and rewriting it teaches the desk to abandon
 * what works. The question is expectancy, not accuracy.
 *
 * The second rule is a cooldown. A calibration bucket is keyed by immutable
 * signal rows, so after a revision the SAME bucket still qualifies on the next
 * pass and the desk rewrites the same skill every six hours. A bucket is due
 * again only when the skill's version changed or new graded cases arrived.
 *
 * PURITY. No storage, DOM, clock or network: the caller reads the state, asks
 * these functions, and persists the answer.
 */

/** A skill is revised only on this many graded fills… */
export const SKILL_REVISE_MIN_FILLS = 5;

/** The evidence a bucket must show. Structural on purpose: the live bucket
 *  type is `SignalCalibrationBucket`, and a test can hand a plain object. */
export interface SkillRevisionEvidence {
    fills: number;
    hitRate: number | null;
    /** Mean net R per fill. The number that decides. */
    expectancyR: number | null;
}

/**
 * Does this bucket earn a revision?
 *
 * Sufficient sample AND negative expectancy. Hit rate is deliberately NOT a
 * condition: 40% at +0.2R is profitable and must not be rewritten, while a
 * bucket at 55% with -0.3R is losing and must be. A bucket with no measured R
 * (all rows expired without a resolution) is not evidence of loss.
 */
export const shouldReviseSkillBucket = (
    bucket: SkillRevisionEvidence,
    minFills: number = SKILL_REVISE_MIN_FILLS,
): boolean => {
    if (!(bucket.fills >= minFills)) return false;
    if (bucket.expectancyR === null || !Number.isFinite(bucket.expectancyR)) return false;
    return bucket.expectancyR < 0;
};

/** What the pass last did to one bucket: the skill version it acted on and the
 *  evidence count it saw. Persisted per user. */
export interface SkillRevisionMark {
    version: string;
    cases: number;
    at: number;
}

export type SkillRevisionState = Record<string, SkillRevisionMark>;

/** The Preferences namespace (per user) that carries the cooldown state. */
export const skillRevisionStateKey = (user: string): string => `skill_revision_state_v1:${user}`;

/** Read a stored state defensively: one malformed mark costs that mark, never
 *  the whole map. */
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

/** Is this bucket due again? Never acted on → yes; a different skill version
 *  (someone else edited it) → yes; more graded cases than the last decision
 *  saw → yes; otherwise the same evidence is skipped. */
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

/** Record a decision for a bucket. Returns a new map; the caller persists it. */
export const markSkillRevision = (
    state: SkillRevisionState,
    bucketKey: string,
    version: string,
    cases: number,
    at: number,
): SkillRevisionState => ({ ...state, [bucketKey]: { version, cases, at } });
