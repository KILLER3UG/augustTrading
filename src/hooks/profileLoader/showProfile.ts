import {
    syncConfidenceCalibrationFromTradeLog,
    syncFromTradeLog,
    syncRollingWindowFromTradeLog,
} from '../../services/backtesting/ModelPerformanceService';
import * as dbService from '../../services/infrastructure/dbService';
import { storageService } from '../../services/infrastructure/StorageService';
import { syncPatternMemory } from '../../services/learning/notebook/patternMemoryNote';
import { syncProfileMemory } from '../../services/learning/notebook/profileNote';
import { filterTradesBySimulationMode } from '../../services/tracking/paperExecution';
import { resolveBootActiveConversation } from '../../services/trade/activeConversationPointer';
import type { Conversation, LoggedTrade, UserProfile } from '../../types';
import { recalculateAnalysisMetrics } from '../../utils/analysisUtils';
import { createNewConversation, LEGACY_LEVERAGE } from '../../utils/conversationUtils';
import { settleMessageRow } from '../../utils/rowSettlement';
import { withTradeSource } from '../../utils/tradeSource';
import { runPeriodicReviews, runUpkeep } from './backgroundUpkeep';
import { showProfileSettings } from './profileSettings';
import type { IsStale, ProfileLoaderArgs } from './types';

/** The saved profile, without an old setting that nothing reads any more. */
export const readProfile = async (username: string, isStale: IsStale): Promise<UserProfile | undefined> => {
    const profile = await dbService.getUserProfile(username);
    if (!isStale() && profile?.settings && 'isEnsembleEnabled' in profile.settings) {
        delete (profile.settings as Record<string, unknown>).isEnsembleEnabled;
        await dbService.saveUserProfile(username, profile);
    }
    return profile;
};

/** Puts a saved profile on screen and starts the work that belongs to it. */
export const showProfile = async (
    app: ProfileLoaderArgs,
    profile: UserProfile,
    username: string,
    isStale: IsStale,
): Promise<void> => {
    try {
        await syncProfileMemory(profile, username);
        await syncPatternMemory(profile.finalTradeSummary, username, profile.tradeLog || []);
    } catch (e) {
        console.warn('[TraderNotebook] Initial sync failed:', e);
    }
    if (isStale()) return;

    const saved = (profile.conversations || []).map(repairConversation);
    const conversations = saved.length > 0 ? saved : [createNewConversation()];
    app.setConversationHistory(conversations);
    const trades = (profile.tradeLog || []).map(t => withTradeSource({ ...t, leverage: t.leverage || LEGACY_LEVERAGE }));
    app.setLoggedTrades(trades);

    await linkSavedCards(conversations, trades, profile);
    runPeriodicReviews(username, trades);
    showProfileSettings(app, profile);
    restoreLearningRules(profile);
    countModelResults(trades);

    // The profile's own pointer goes first. The older one of the chat is read only when that one leads nowhere.
    const { conversationId } = resolveBootActiveConversation(
        profile.lastActiveConversationId,
        conversations.map(c => c.id),
        username,
    );
    const lastActive = conversations.find(c => c.id === conversationId) || conversations[0];
    app.setActiveConversationId(lastActive.id);

    void runUpkeep(username, (profile.tradeLog || []).length, app.toast, isStale);
};

const repairConversation = (conversation: Conversation): Conversation => {
    const leverage = conversation.leverage || LEGACY_LEVERAGE;
    const messages = (conversation.messages || []).map(message => {
        const next = message.analysis
            ? { ...message, analysis: recalculateAnalysisMetrics(message.analysis, leverage) }
            : message;
        // The run ended with the app, so the message must not look as if it were still being written.
        return next.isStreaming ? settleMessageRow(next, 'interrupted') : next;
    });
    return { ...conversation, leverage, messages };
};

/** Links the saved cards to their data, so that decided ones look decided. */
const linkSavedCards = async (
    conversations: Conversation[],
    trades: LoggedTrade[],
    profile: UserProfile,
): Promise<void> => {
    try {
        const { hydrateCardsFromMessages } = await import('../../services/trade/cardHydration');
        hydrateCardsFromMessages(conversations.flatMap(c => c.messages), trades, {
            hybridIntelligenceEnabled: profile.settings?.isHybridIntelligenceEnabled,
        });
    } catch { /* The cards then stay as they were saved. */ }
};

/** Takes the learning rules from the profile when this device has none. */
const restoreLearningRules = ({ learningRules }: UserProfile): void => {
    if (!learningRules?.rules?.length) return;
    if (storageService.loadLearningRules().rules?.length) return;
    storageService.saveLearningRules({ rules: learningRules.rules, lastUpdated: learningRules.lastUpdated, version: 2 });
};

/** Counts how each model did, again from the whole trade log, so that a result that was changed later is counted right.
 *  Paper trades say nothing about real results and stay out. */
const countModelResults = (trades: LoggedTrade[]): void => {
    const realTrades = filterTradesBySimulationMode(trades, 'real');
    syncFromTradeLog(realTrades);
    syncRollingWindowFromTradeLog(realTrades);
    syncConfidenceCalibrationFromTradeLog(realTrades);
};
