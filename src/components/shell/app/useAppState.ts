import { useCallback, useState } from 'react';
import { useActiveModelConfigs } from '../../../hooks/useActiveModelConfigs';
import { useAppSettings } from '../../../hooks/useAppSettings';
import { useConversations } from '../../../hooks/useConversations';
import { useModelCatalogRefresh } from '../../../hooks/useModelCatalogRefresh';
import useNetworkStatus from '../../../hooks/useNetworkStatus';
import { useNotebookReviewTrigger } from '../../../hooks/useNotebookReviewTrigger';
import { useProviderConfigs } from '../../../hooks/useProviderConfigs';
import type { AppSurface } from '../../../hooks/useSurface';
import { useSurfaceRouter } from '../../../hooks/useSurfaceRouter';
import { useUIState } from '../../../hooks/useUIState';
import type { HybridDataPacket } from '../../../services/analysis/hybridPacket/types';
import { setWorkspaceLayout } from '../../../utils/workspaceLayout';
import { useSettingsModalRoute } from '../../settings/useSettingsModalRoute';
import { useConfirmDialog } from '../../shared/ConfirmDialog';
import { useToastActions } from '../../shared/Toast';

/** What the whole app shares: open windows, providers, chats, settings and the page. */
export const useAppState = () => {
    const toast = useToastActions();
    const { confirm: confirmDialog, ConfirmDialogComponent } = useConfirmDialog();

    const windows = useUIState();
    const { isSettingsMenuVisible, setIsSettingsMenuVisible } = windows;
    const [isWatchListVisible, setIsWatchListVisible] = useState(false);
    const [utilityRailOpen, setUtilityRailOpen] = useState(false);
    const [isJobsDrawerVisible, setIsJobsDrawerVisible] = useState(false);

    const {
        configs: providerConfigs, isLoaded: providerConfigsLoaded, readyProviders, modelIdToName,
        handleUpdateProvider, handleAddCustomProvider, handleRemoveProvider, handleToggleProvider: handleToggleProviderConfig,
    } = useProviderConfigs();
    // Keeps every list of models up to date with what the providers offer now.
    const { refreshNow: refreshModelCatalog } = useModelCatalogRefresh(providerConfigs, handleUpdateProvider);

    const { selectedOcrModel, ...conversations } = useConversations();
    const { memoryModel: storedMemoryModel, ...settings } = useAppSettings();

    // Memory, reviews and reading pictures follow the model chosen in the composer. The stored choices only count
    // without one.
    const modelConfigs = useActiveModelConfigs({
        readyProviders, memoryConfig: settings.memoryConfig, storedMemoryModel, visionModel: settings.visionModel, selectedOcrModel,
    });
    useNotebookReviewTrigger(modelConfigs.effectiveMemoryConfig, readyProviders, toast);

    const { surface, setSurface, journalTab, journalOpenNonce, handleSurfaceSelect, openJournal } = useSurfaceRouter({
        isSettingsMenuVisible, setIsSettingsMenuVisible,
        isWatchListVisible, setIsWatchListVisible,
    });
    /** Changes the page, from the rail or by Alt and a number. Analyze and Agents are one workspace in two layouts. */
    const selectSurface = useCallback((next: AppSurface) => {
        setWorkspaceLayout(next === 'agents' ? 'chat' : 'desk');
        handleSurfaceSelect(next);
    }, [handleSurfaceSelect]);
    const settingsRoute = useSettingsModalRoute(setIsSettingsMenuVisible, openJournal);

    /** The market data of the last result that August looked up by itself. */
    const [currentHybridData, setCurrentHybridData] = useState<HybridDataPacket | null>(null);
    const { isOnline, wasOffline } = useNetworkStatus();

    return {
        toast, confirmDialog, ConfirmDialogComponent,
        ...windows,
        isWatchListVisible, setIsWatchListVisible, utilityRailOpen, setUtilityRailOpen, isJobsDrawerVisible, setIsJobsDrawerVisible,
        providerConfigs, providerConfigsLoaded, readyProviders, modelIdToName, refreshModelCatalog,
        handleUpdateProvider, handleAddCustomProvider, handleRemoveProvider, handleToggleProviderConfig,
        ...conversations,
        ...settings,
        ...modelConfigs,
        surface, setSurface, selectSurface, journalTab, journalOpenNonce,
        ...settingsRoute,
        currentHybridData, setCurrentHybridData,
        isOnline, wasOffline,
    };
};

export type AppState = ReturnType<typeof useAppState>;
