/**
 * attributedInsightStore — read, add and replace attributed insights, which live
 * as distilled facts in the trader notebook. Its own module so severityInsights
 * can write them without importing PatternMemorySynthesisService, which calls
 * back into severityInsights.
 */
import type { AttributedInsight } from '../../types/learning';
import { loadDistilledFacts, mergeDistilledFact } from './distilledMemory';
import { devLog } from '../../utils/devLog';

/**
 * Load attributed insights — a sync derivation from the notebook cache.
 * Order is oldest-first (the notebook cache order), matching the old store's
 * append-order semantics that the cap and `.slice(-3)` consumers rely on.
 */
export function loadAttributedInsights(): AttributedInsight[] {
    return loadDistilledFacts();
}

/**
 * Add a new attributed insight.
 *
 * `id` is optional: when omitted a random id is generated. Callers that
 * need idempotent writes (e.g. R-severity insights, whose ids are derived
 * from the trade/setup) can pass a stable id so re-running the same job
 * updates the existing row instead of duplicating it — dedupe/update is
 * handled by the store (writeDistilledFact merges on id + fingerprint).
 */
export function addAttributedInsight(
    insight: Omit<AttributedInsight, 'id' | 'createdAt' | 'wasValidated' | 'timesUsed' | 'timesHelpful' | 'qualityScore'> & { id?: string }
): AttributedInsight {
    const newInsight: AttributedInsight = {
        ...insight,
        id: insight.id ?? `insight-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        createdAt: new Date().toISOString(),
        wasValidated: false,
        timesUsed: 0,
        timesHelpful: 0,
        qualityScore: 50, // Default neutral score
    };

    // mergeDistilledFact returns the EFFECTIVE stored fact — when a
    // fingerprint twin already exists, the caller's id is absorbed and the
    // real (stored) record is returned so downstream usage marks land on it.
    const stored = mergeDistilledFact(newInsight);

    devLog(`[PatternMemorySynthesis] Added insight: "${insight.insight.slice(0, 50)}..."`);
    return stored;
}

/**
 * Replace a stored insight in place (keeps the file identity and any fields
 * the caller did not override). Used by the idempotent severity/provider
 * upserts, which re-derive rows with fresh magnitudes but must preserve
 * feedback counters.
 */
export function upsertAttributedInsight(insight: AttributedInsight): AttributedInsight {
    return mergeDistilledFact(insight);
}
