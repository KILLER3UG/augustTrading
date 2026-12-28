import { DEFAULT_FRAMEWORKS } from '../../constants/models';
import * as dbService from '../../services/infrastructure/dbService';
import { createNewConversation } from '../../utils/conversationUtils';
import { getFirstReadyProvider } from '../../utils/providerUtils';
import { DEFAULT_SUMMARY_CHARS } from './profileSettings';
import type { ProfileLoaderArgs } from './types';

/** Empties the app. With a name, the empty state is also saved as that profile. */
export const showEmptyProfile = async (app: ProfileLoaderArgs, usernameToSave?: string | null): Promise<void> => {
    app.handleCancelAnalysis();
    const conversation = createNewConversation();
    const firstReady = getFirstReadyProvider(app.providerConfigs);
    const summarizationProvider = firstReady?.id || '';
    const summarizationModel = firstReady?.selectedModel || '';

    app.setConversationHistory([conversation]);
    app.setActiveConversationId(conversation.id);
    app.setLoggedTrades([]);
    app.setTradeSummaries([]);
    app.setFinalTradeSummary(null);
    app.setGlobalMemory(undefined);
    app.setIsGlobalMemoryEnabled(true);
    app.setMemoryConfig(null);
    app.setMemoryModel('');
    app.setCustomInstructions({ general: [] });
    app.setIsHybridIntelligenceEnabled(false);
    app.setActiveFrameworks(DEFAULT_FRAMEWORKS);
    app.setSummaryCharLimit(DEFAULT_SUMMARY_CHARS);
    app.setSummarizationProvider(summarizationProvider);
    app.setSummarizationModel(summarizationModel);

    if (!usernameToSave) return;
    await dbService.saveUserProfile(usernameToSave, {
        conversations: [conversation],
        tradeLog: [],
        tradeSummaries: [],
        finalTradeSummary: null,
        globalMemory: undefined,
        settings: {
            activeFrameworks: DEFAULT_FRAMEWORKS,
            summaryCharLimit: DEFAULT_SUMMARY_CHARS,
            summarizationProvider,
            summarizationModel,
            visionModel: '',
            isGlobalMemoryEnabled: false,
            customInstructions: { general: [] },
            isHybridIntelligenceEnabled: false,
            useAlgorithmicSummary: false,
            useAlgorithmicInsights: false,
            memoryProvider: '',
            memoryModel: '',
        },
        lastActiveConversationId: conversation.id,
    });
};
