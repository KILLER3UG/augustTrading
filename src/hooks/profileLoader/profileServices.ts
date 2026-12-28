import { initModelPerformanceService } from '../../services/backtesting/ModelPerformanceService';
import * as dbService from '../../services/infrastructure/dbService';
import { initNativeStatusBar } from '../../services/infrastructure/NativeStatusBar';
import { offlineQueue } from '../../services/infrastructure/OfflineQueueService';
import { initPromptOverrides } from '../../services/infrastructure/PromptOverrideService';
import { initStrategyDocs } from '../../services/infrastructure/StrategyService';
import GlobalLearningService from '../../services/learning/GlobalLearningService';
import { setInsightsUser } from '../../services/learning/insights/insightStore';
import { migrateInsightPreference, migrateProfileInsights } from '../../services/learning/insights/migrateInsights';
import { initMemoryFiles } from '../../services/learning/notebook/loadNotebook';
import { hydrateRegimeLedger } from '../../services/learning/regimeLedger';
import { OutcomeAutopilotService } from '../../services/ui/OutcomeAutopilotService';
import { PriceAlertService } from '../../services/ui/PriceAlertService';
import type { IsStale } from './types';

/** Stops what runs for the old profile. `watchService` and `levelWatchService` do that themselves. */
export const stopOldProfileServices = async (username: string): Promise<void> => {
    const { resetTracker } = await import('../../services/tracking/trackerService');
    OutcomeAutopilotService.reset();
    resetTracker();
    PriceAlertService.reset();
    offlineQueue.setActiveUser(username);
};

/** Starts everything that works for one profile, before the profile itself is read. The name is always passed, because
 *  the active user is still the old one. Returns nothing when a newer load has started, otherwise the reading of the
 *  memory files, which goes on beside the rest. */
export const startProfileServices = async (
    username: string,
    isStale: IsStale,
): Promise<{ memoryReady: Promise<void> } | null> => {
    await dbService.initDatabase();
    await initNativeStatusBar();
    await initModelPerformanceService();
    if (isStale()) return null;

    if (!await loadPromptSources(username, isStale)) return null;

    const memoryReady = readMemoryFiles(username, isStale);
    if (!await tidySkills(username, isStale)) return null;

    void hydrateRegimeLedger(username).catch(() => { /* Prompts then go without it. */ });

    if (!await startMonitoring(username, isStale)) return null;
    if (!await openInsights(username, isStale)) return null;
    return { memoryReady };
};

/** The trader's own prompts, strategies, notebook and skills. */
const loadPromptSources = async (username: string, isStale: IsStale): Promise<boolean> => {
    await initPromptOverrides(username);
    if (isStale()) return false;
    await initStrategyDocs(username);
    if (isStale()) return false;
    await initMemoryFiles(username);
    void import('../../services/learning/sharedMemory/readMemories').then(async m => {
        await m.readGlobalMemories(); // prompts read the copy this keeps
        await m.syncExtMemoriesToActiveNotebook(username);
    }).catch(() => {});
    if (isStale()) return false;

    // Moves old facts into the notebook, before anything reads them. The old copy stays until all of them are saved.
    const { migrateProfileMemoryToFacts } = await import('../../services/learning/facts/migrateFacts');
    await migrateProfileMemoryToFacts(username);
    if (isStale()) return false;

    const { seedBundledSkills } = await import('../../services/learning/bundledSkills');
    await seedBundledSkills(username);
    return !isStale();
};

/** Reads the memory files that every prompt needs, and then takes over the old notebook. Nothing old is deleted. */
const readMemoryFiles = async (username: string, isStale: IsStale): Promise<void> => {
    const { migrateLegacyNotebookToCuratedMemory } =
        await import('../../services/learning/curatedMemory/migrateNotebookMemory');
    const { primeCuratedMemorySnapshot } = await import('../../services/learning/curatedMemory/promptSnapshot');
    await primeCuratedMemorySnapshot(username);
    if (isStale()) return;
    await migrateLegacyNotebookToCuratedMemory(username);
};

/** Skills by the agent that weren't used for 14 days are marked, and after 30 days archived. Both can be undone. */
const tidySkills = async (username: string, isStale: IsStale): Promise<boolean> => {
    const { primeSkillMetaCache } = await import('../../services/learning/skills/skillStatus');
    const { runSkillCurator } = await import('../../services/learning/skills/skillTrust');
    await primeSkillMetaCache(username);
    if (isStale()) return false;
    void runSkillCurator({ username }).catch(() => { /* The next start tries again. */ });
    return true;
};

/** Alerts, the watch on open plans, and the background work. Most of it is imported here, so that the app starts
 *  without loading it. */
const startMonitoring = async (username: string, isStale: IsStale): Promise<boolean> => {
    await PriceAlertService.init(username);
    if (isStale()) return false;
    await OutcomeAutopilotService.init(username);
    if (isStale()) return false;
    const { initTracker } = await import('../../services/tracking/trackerService');
    await initTracker(username);
    if (isStale()) return false;
    await import('../../services/trade/autonomySettings').then(m => m.initAutonomy(username));
    await import('../../services/trade/autonomyEngine').then(m => m.ensureBackgroundLoops());
    return !isStale();
};

const openInsights = async (username: string, isStale: IsStale): Promise<boolean> => {
    await migrateInsightPreference();
    if (isStale()) return false;
    await GlobalLearningService.setActiveUser(username);
    if (isStale()) return false;
    setInsightsUser(username);
    // Must run before the profile is shown, or the old fields would be saved again. When it fails, the next start tries
    // again.
    await migrateProfileInsights(username);
    return !isStale();
};
