import { useCallback, useEffect, useRef } from 'react';
import * as dbService from '../services/infrastructure/dbService';
import { storageService } from '../services/infrastructure/StorageService';
import { useSaveOnUnload } from './useSaveOnUnload';
import type { UserProfile, Conversation, LoggedTrade, TradeSummary, GlobalMemory } from '../types';
import type { ProviderConfig } from '../types/provider';
import { devLog } from '../utils/devLog';

interface ProfileSettingsState {
    activeFrameworks: string[];
    summaryCharLimit: number;
    summarizationProvider: string;
    summarizationModel: string;
    visionModel: string;
    isGlobalMemoryEnabled: boolean;
    isStrategiesEnabled: boolean;
    customInstructions: UserProfile['settings']['customInstructions'];
    isHybridIntelligenceEnabled: boolean;
    useAlgorithmicSummary: boolean;
    useAlgorithmicInsights: boolean;
}

interface UseProfilePersistenceArgs extends ProfileSettingsState {
    activeUsername: string | null;
    /** True once the active profile has been loaded. A ref, so that a change doesn't start a save. */
    profileReadyRef?: React.MutableRefObject<boolean>;
    activeConversationId: string | null;
    setSaveStatus: React.Dispatch<React.SetStateAction<'SAVED' | 'SAVING' | 'ERROR'>>;

    conversationHistory: Conversation[];
    loggedTrades: LoggedTrade[];
    tradeSummaries: TradeSummary[];
    finalTradeSummary: string | null;
    globalMemory: GlobalMemory | undefined;
    memoryConfig: ProviderConfig | null;
    memoryModel: string;

    isAnalysisInProgress: boolean;

    toast: { error: (title: string, message?: string) => void };
}

interface UseProfilePersistenceResult {
    /** The last profile payload actually persisted — dirty checks compare
     *  against it by reference. */
    lastSavedSnapshotRef: React.MutableRefObject<Partial<Omit<UserProfile, 'username'>> | null>;
    /** Full-profile snapshot (the heavy payload, conversations included). */
    buildProfileSnapshot: () => Partial<Omit<UserProfile, 'username'>>;
}

/**
 * Saves the profile. Chats and trades are large and saved only when they change; settings are small and saved
 * separately. During a run it also saves every 15 seconds, and again when the tab closes.
 */
/** Are two sets of settings the same? `customInstructions` is an object and compared as text. */
const settingsEqual = (a: Record<string, unknown> | null | undefined, b: Record<string, unknown> | null | undefined): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
        const av = a[k];
        const bv = b[k];
        if (av === bv) continue;
        if (av && bv && typeof av === 'object' && typeof bv === 'object') {
            if (JSON.stringify(av) === JSON.stringify(bv)) continue;
        }
        return false;
    }
    return true;
};

export const useProfilePersistence = (args: UseProfilePersistenceArgs): UseProfilePersistenceResult => {
    const {
        activeUsername, activeConversationId, setSaveStatus, toast, profileReadyRef,
        conversationHistory, loggedTrades, tradeSummaries,
        finalTradeSummary, globalMemory,
        memoryConfig, memoryModel,
        isAnalysisInProgress,
        activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel,
        visionModel, isGlobalMemoryEnabled, isStrategiesEnabled,
        customInstructions,
        isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights,
    } = args;

    const lastSavedSnapshotRef = useRef<Partial<Omit<UserProfile, 'username'>> | null>(null);
    // What the settings save last wrote. The save of the data has its own.
    const lastSavedSettingsRef = useRef<Record<string, unknown> | null>(null);
    const buildProfileSnapshot = useCallback((): Partial<Omit<UserProfile, 'username'>> => ({
        conversations: conversationHistory,
        tradeLog: loggedTrades,
        tradeSummaries: tradeSummaries,
        finalTradeSummary: finalTradeSummary,
        globalMemory: globalMemory,
        settings: { activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel, visionModel, isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights, memoryProvider: memoryConfig?.id || '', memoryModel },
        lastActiveConversationId: activeConversationId || undefined,
        // The learned rules go into the profile too, so that they are in backups and survive when the browser's storage
        // is cleared.
        learningRules: storageService.loadLearningRules(),
    }), [conversationHistory, loggedTrades, activeFrameworks, activeConversationId, tradeSummaries, finalTradeSummary, globalMemory, summaryCharLimit, summarizationProvider, summarizationModel, visionModel, isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights, memoryConfig, memoryModel]);

    // Two saves: the data when chats, trades, summaries or memory change, and the settings by themselves. dbService
    // puts them together.

    /**
     * True only while the shown data belongs to a loaded profile. Also checked when a delayed save runs, because the
     * profile may have changed since, and one trader's data would be saved under another's name.
     */
    const canPersist = (): boolean => !profileReadyRef || profileReadyRef.current === true;

    // (1) DATA save — heavy payload, only on real data changes.
    useEffect(() => {
        if (!activeUsername || !canPersist()) return;
        // Never save a profile that wasn't loaded: it would overwrite it with whatever is on screen.
        if (profileReadyRef && !profileReadyRef.current) return;

        // This runs with every piece of an answer, so the state changes only when it is different.
        setSaveStatus(prev => (prev === 'SAVING' ? prev : 'SAVING'));

        const handler = setTimeout(async () => {
            // Re-checked: the switch may have begun after this timer was armed.
            if (!canPersist()) return;
            try {
                // Not in the list of dependencies: a change of a setting would then save everything. The ref always has
                // the newest data.
                const profileData = heartbeatSnapshotRef.current();
                await dbService.saveUserProfile(activeUsername, profileData);
                lastSavedSnapshotRef.current = profileData;
                setSaveStatus('SAVED');
            } catch (err) {
                console.error("Failed to save user profile (data):", err);
                setSaveStatus('ERROR');
            }
        }, 1500);

        return () => {
            clearTimeout(handler);
        };
    }, [conversationHistory, loggedTrades, tradeSummaries, finalTradeSummary, globalMemory, activeUsername, setSaveStatus]);

    // Which fields are settings; used by both the save and the check at closing.
    const buildSettingsSnapshot = useCallback(() => ({
        activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel, visionModel, isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights, memoryProvider: memoryConfig?.id || '', memoryModel,
    }), [activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel, visionModel, isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights, memoryConfig, memoryModel]);

    // Settings, 2.5 seconds after the last change.
    useEffect(() => {
        if (!activeUsername || !canPersist()) return;

        // Shows in the header whether it worked.
        setSaveStatus(prev => (prev === 'SAVING' ? prev : 'SAVING'));

        const handler = setTimeout(async () => {
            if (!canPersist()) return;
            try {
                // Only the settings sub-object — no conversations, no trades,
                // no base64 images. This is a cheap write.
                await dbService.saveUserProfile(activeUsername, {
                    settings: buildSettingsSnapshot(),
                });
                lastSavedSettingsRef.current = buildSettingsSnapshot();
                setSaveStatus('SAVED');
            } catch (err) {
                console.error("Failed to save user profile (settings):", err);
                setSaveStatus('ERROR');
                toast.error('Settings not saved', 'Your changes could not be saved. Check storage permissions and try again.');
            }
        }, 2500);

        return () => {
            clearTimeout(handler);
        };
    }, [activeFrameworks, summaryCharLimit, summarizationProvider, summarizationModel, visionModel, isGlobalMemoryEnabled, isStrategiesEnabled, customInstructions,isHybridIntelligenceEnabled, useAlgorithmicSummary, useAlgorithmicInsights, memoryConfig, memoryModel, activeUsername, setSaveStatus, toast]);

    // During a run the messages change all the time, so the normal save never gets its turn. This saves every 15
    // seconds. The newest data comes from a ref that is set during render; inside the effect it would stay as it was at
    // the start of the run.
    const heartbeatSnapshotRef = useRef(buildProfileSnapshot);
    heartbeatSnapshotRef.current = buildProfileSnapshot;
    useEffect(() => {
        if (!activeUsername || !isAnalysisInProgress || !canPersist()) return;
        const interval = setInterval(async () => {
            if (!canPersist()) return;
            try {
                const last = lastSavedSnapshotRef.current;
                const snapshot = heartbeatSnapshotRef.current();
                // Nothing changed since the last save.
                const dirty = !last
                    || last.conversations !== snapshot.conversations
                    || last.tradeLog !== snapshot.tradeLog
                    || last.tradeSummaries !== snapshot.tradeSummaries
                    || last.finalTradeSummary !== snapshot.finalTradeSummary
                    || last.globalMemory !== snapshot.globalMemory;
                if (!dirty) return;
                await dbService.saveUserProfile(activeUsername, snapshot);
                lastSavedSnapshotRef.current = snapshot;
            } catch (err) {
                console.error('Failed to save user profile (heartbeat):', err);
            }
        }, 15000);
        return () => clearInterval(interval);
    }, [activeUsername, isAnalysisInProgress]);

    // When the tab closes or is hidden, the newest data is saved at once.
    useSaveOnUnload({
        enabled: !!activeUsername && canPersist(),
        getSnapshot: buildProfileSnapshot,
        isDirty: () => {
            const last = lastSavedSnapshotRef.current;
            if (!last) return true; // never saved yet
            // A change always makes a new array, so comparing the references is enough.
            if (last.conversations !== conversationHistory
                || last.tradeLog !== loggedTrades
                || last.tradeSummaries !== tradeSummaries
                || last.finalTradeSummary !== finalTradeSummary
                || last.globalMemory !== globalMemory
                || last.lastActiveConversationId !== (activeConversationId || undefined)) {
                return true;
            }
            // A setting changed just before closing isn't saved yet, so it counts as well.
            if (!settingsEqual(lastSavedSettingsRef.current as Record<string, unknown> | null, buildSettingsSnapshot())) {
                return true;
            }
            return false;
        },
        save: async (snapshot) => {
            if (!activeUsername || !canPersist()) return;
            await dbService.saveUserProfile(activeUsername, snapshot);
            lastSavedSnapshotRef.current = snapshot;
        },
        onFlushed: () => {
            // Don't touch React state during unload — just log for diagnostics.
            devLog('[App] Flushed pending save on unload');
        },
    });

    return { lastSavedSnapshotRef, buildProfileSnapshot };
};
