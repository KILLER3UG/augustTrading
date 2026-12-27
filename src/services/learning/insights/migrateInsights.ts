/** Moves insights that older versions kept elsewhere into the notebook. Both run at every sign-in and are safe to repeat. */

import type { AttributedInsight, UserProfile } from '../../../types';
import { getActiveUsername } from '../../../utils/activeUser';
import { devLog } from '../../../utils/devLog';
import { getUserProfile, saveUserProfile } from '../../infrastructure/dbService';
import { getPreferenceObject, PREF_KEYS, removePreference } from '../../infrastructure/PreferencesService';
import { flushInsightWrites, forgetInsightCache, saveInsight } from './insightStore';

/** Moves the insights that had their own preference key, then removes the key. */
export const migrateInsightPreference = async (): Promise<number> => {
    let migrated = 0;
    try {
        const key = `${PREF_KEYS.ATTRIBUTED_INSIGHTS}_${getActiveUsername()}`;
        const old = await getPreferenceObject<AttributedInsight[]>(key);
        if (Array.isArray(old)) {
            for (const insight of old) {
                if (!insight?.id || !insight.insight) continue;
                saveInsight(insight);
                migrated++;
            }
            forgetInsightCache();
        }
        if (old !== undefined) await removePreference(key);
        if (migrated > 0) devLog(`[insights] Migrated ${migrated} attributed insights into the notebook`);
    } catch (e) {
        console.warn('[insights] Legacy insight migration failed (will retry next boot):', e);
    }
    return migrated;
};

/** The field an old saved profile can still have, on itself and inside `globalMemory`. */
interface OldInsights { insightKnowledgeBase?: { insights?: unknown[] } }

const insightsIn = (holder: OldInsights | undefined): unknown[] => {
    const insights = holder?.insightKnowledgeBase?.insights;
    return Array.isArray(insights) ? insights : [];
};

const textOf = (value: unknown): string => typeof value === 'string' ? value : '';

const fromOldInsight = (value: unknown): AttributedInsight | null => {
    if (!value || typeof value !== 'object') return null;
    const old = value as Record<string, unknown>;
    const id = textOf(old.id);
    const insight = textOf(old.insight);
    if (!id || !insight.trim()) return null;
    const coin = textOf(old.coin).trim();
    const pattern = textOf(old.pattern).trim();
    return {
        id: `legacy-${id}`,
        insight,
        sourceProvider: 'legacy',
        category: coin ? 'coin' : pattern ? 'pattern' : 'global',
        scope: coin || pattern || undefined,
        qualityScore: 50,
        wasValidated: false,
        timesUsed: 0,
        timesHelpful: 0,
        timesNotHelpful: 0,
        createdAt: textOf(old.createdAt) || new Date().toISOString(),
        tradeId: textOf(old.sourceTradeId),
    };
};

/**
 * Moves the insights out of the saved profile. Run it before the profile is loaded, or the next save puts them back.
 * The profile holds their only other copy, so they stay there until the notebook has them all.
 */
export const migrateProfileInsights = async (username: string): Promise<number> => {
    let migrated = 0;
    try {
        const profile = await getUserProfile(username) as (OldInsights & { globalMemory?: OldInsights }) | null | undefined;
        if (!profile) return 0;
        const { globalMemory } = profile;
        for (const old of [...insightsIn(profile), ...insightsIn(globalMemory)]) {
            const insight = fromOldInsight(old);
            if (!insight) continue;
            saveInsight(insight);
            migrated++;
        }
        if (migrated > 0) forgetInsightCache();

        const landed = await flushInsightWrites();
        if (!landed.ok) {
            console.warn(`[insights] ${migrated} insight(s) did NOT reach the notebook (${landed.error}) — they stay in the profile and the next boot retries`);
            return migrated;
        }
        const hasOldField = globalMemory !== undefined && globalMemory !== null && 'insightKnowledgeBase' in globalMemory;
        if (migrated > 0 || hasOldField) {
            const cleared = {
                insightKnowledgeBase: undefined,
                ...(hasOldField ? { globalMemory: { ...globalMemory, insightKnowledgeBase: undefined } } : {}),
            };
            await saveUserProfile(username, cleared as unknown as Partial<UserProfile>);
        }
        if (migrated > 0) devLog(`[insights] Migrated ${migrated} trade insights from the profile into the notebook`);
    } catch (e) {
        console.warn('[insights] Profile insight migration failed (they stay in the profile, will retry next boot):', e);
    }
    return migrated;
};
