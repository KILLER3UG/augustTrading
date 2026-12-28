import { DEFAULT_FRAMEWORKS } from '../../constants/models';
import type { CustomInstruction, CustomInstructionsMap, UserProfile } from '../../types';
import { getFirstReadyProvider } from '../../utils/providerUtils';
import { MAX_TRADE_SUMMARIES } from '../useRecentInsights';
import type { ProfileLoaderArgs } from './types';

export const DEFAULT_SUMMARY_CHARS = 4000;

type SavedInstructions = CustomInstruction[] | string | undefined;

/** Puts a profile's settings and summaries on screen, all at once, with no `await` in between. */
export const showProfileSettings = (app: ProfileLoaderArgs, profile: UserProfile): void => {
    const settings: Partial<UserProfile['settings']> = profile.settings ?? {};
    const firstReady = getFirstReadyProvider(app.providerConfigs);

    app.setTradeSummaries((profile.tradeSummaries || []).slice(-MAX_TRADE_SUMMARIES));
    app.setFinalTradeSummary(profile.finalTradeSummary || null);
    app.setActiveFrameworks(settings.activeFrameworks || DEFAULT_FRAMEWORKS);

    app.setSummaryCharLimit(settings.summaryCharLimit || DEFAULT_SUMMARY_CHARS);
    app.setSummarizationProvider(settings.summarizationProvider || firstReady?.id || '');
    app.setSummarizationModel(settings.summarizationModel || firstReady?.selectedModel || '');
    app.setVisionModel(settings.visionModel || '');
    app.setUseAlgorithmicSummary(settings.useAlgorithmicSummary ?? false);
    app.setUseAlgorithmicInsights(settings.useAlgorithmicInsights ?? false);

    // On, unless the trader turned it off. Each strategy also has its own switch.
    app.setIsStrategiesEnabled(settings.isStrategiesEnabled ?? true);
    app.setIsHybridIntelligenceEnabled(settings.isHybridIntelligenceEnabled ?? false);
    app.setCustomInstructions(mergeInstructions(settings.customInstructions));

    const memoryConfig = app.providerConfigs.find(p => p.id === settings.memoryProvider) || null;
    app.setGlobalMemory(profile.globalMemory);
    // On, unless the trader turned it off.
    app.setIsGlobalMemoryEnabled(settings.isGlobalMemoryEnabled ?? true);
    app.setMemoryConfig(memoryConfig);
    app.setMemoryModel(settings.memoryModel || memoryConfig?.selectedModel || firstReady?.selectedModel || '');
};

/** One list from the three that older profiles can have, so that no rule of the trader is lost. Very old profiles hold
 *  plain text instead of a list. */
const mergeInstructions = (saved: unknown): CustomInstructionsMap => {
    const lists = (saved ?? {}) as Record<'general' | 'accuracyOriginal' | 'accuracyPure', SavedInstructions>;
    const general: CustomInstruction[] = [];
    const add = (list: SavedInstructions, title: string): void => {
        if (!list) return;
        if (typeof list === 'string') {
            if (list.trim()) general.push({ id: 'migrated-' + title, title, content: list, isActive: true });
            return;
        }
        for (const instruction of list) {
            if (!general.some(kept => kept.id === instruction.id)) general.push(instruction);
        }
    };
    add(lists.general, 'Legacy General');
    add(lists.accuracyOriginal, 'Legacy Accuracy');
    add(lists.accuracyPure, 'Legacy Pure');
    return { general };
};
