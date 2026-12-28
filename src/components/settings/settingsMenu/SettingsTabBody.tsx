import React, { lazy } from 'react';
import { isProviderReady } from '../../../utils/providerUtils';
import type { SettingsTab } from '../settingsSections';
import type { SettingsMenuProps } from './settingsMenuProps';
import type { KeptTabState } from './useKeptTabState';

// Each tab loads when it is opened.
const JournalTab = lazy(() => import('../tabs/JournalTab'));
const ModelsTab = lazy(() => import('../tabs/ModelsTab'));
const ProfileTab = lazy(() => import('../tabs/ProfileTab'));
const GeneralTab = lazy(() => import('../tabs/GeneralTab'));
const PaperTab = lazy(() => import('../tabs/PaperTab'));
const PromptsTab = lazy(() => import('../tabs/PromptsTab'));
const MemoryTab = lazy(() => import('../tabs/MemoryTab'));
const StrategiesTab = lazy(() => import('../tabs/StrategiesTab'));
const ActionsTab = lazy(() => import('../tabs/ActionsTab'));

interface SettingsTabBodyProps {
    activeTab: SettingsTab;
    menu: SettingsMenuProps;
    kept: KeptTabState;
    onSelectTab: (tab: SettingsTab) => void;
    /** Whether a provider has unsaved changes. */
    onDirty: (isDirty: boolean) => void;
}

/** The page itself. Learning and skills are drawn by the app and have none here. */
export const SettingsTabBody: React.FC<SettingsTabBodyProps> = ({ activeTab, menu, kept, onSelectTab, onDirty }) => {
    switch (activeTab) {
        case 'journal':
            return (
                <JournalTab tab={{
                    loggedTrades: menu.loggedTrades,
                    username: menu.username,
                    onClose: menu.onClose,
                    onOpenJournal: menu.onOpenJournal,
                    onOpenLearn: menu.onOpenLearn,
                    useAlgorithmicSummary: menu.useAlgorithmicSummary,
                    onToggleAlgorithmicSummary: menu.onToggleAlgorithmicSummary,
                    useAlgorithmicInsights: menu.useAlgorithmicInsights,
                    onToggleAlgorithmicInsights: menu.onToggleAlgorithmicInsights,
                    summaryCharLimit: menu.summaryCharLimit,
                    onUpdateSummaryCharLimit: menu.onUpdateSummaryCharLimit,
                }} />
            );
        case 'models':
            return (
                <ModelsTab tab={{
                    providerConfigs: menu.providerConfigs,
                    providerConfigsLoaded: menu.providerConfigsLoaded,
                    readyConfigProviders: (menu.providerConfigs ?? []).filter(isProviderReady),
                    onUpdateProvider: menu.onUpdateProvider,
                    onAddCustomProvider: menu.onAddCustomProvider,
                    onRemoveProvider: menu.onRemoveProvider,
                    onToggleProviderConfig: menu.onToggleProviderConfig,
                    setIsDirty: onDirty,
                }} />
            );
        case 'profile':
            return (
                <ProfileTab tab={{
                    loggedTrades: menu.loggedTrades,
                    username: menu.username,
                    providerConfigs: menu.providerConfigs,
                    providerConfigsLoaded: menu.providerConfigsLoaded,
                    onSwitchUser: menu.onSwitchUser,
                    onExportData: menu.onExportData,
                    setActiveTab: onSelectTab,
                }} />
            );
        case 'general':
            return (
                <GeneralTab tab={{
                    isHybridIntelligenceEnabled: menu.isHybridIntelligenceEnabled,
                    onToggleHybridIntelligence: menu.onToggleHybridIntelligence,
                    setIsHybridIntelligenceEnabled: menu.setIsHybridIntelligenceEnabled,
                    deskToolsEnabled: kept.deskToolsEnabled,
                    setDeskToolsEnabled: kept.setDeskToolsEnabled,
                    idleMotionEnabled: kept.idleMotionEnabled,
                    isAdvancedOpen: kept.isAdvancedOpen,
                    setIsAdvancedOpen: kept.setIsAdvancedOpen,
                }} />
            );
        case 'paper':
            return (
                <PaperTab tab={{
                    username: menu.username,
                }} />
            );
        case 'prompts':
        case 'instructions':
            return (
                <PromptsTab tab={{
                    activeTab,
                    username: menu.username,
                    customInstructions: menu.customInstructions,
                    setCustomInstructions: menu.setCustomInstructions,
                    activeInstructionTab: kept.activeInstructionTab,
                    setActiveInstructionTab: kept.setActiveInstructionTab,
                }} />
            );
        case 'memory':
            return (
                <MemoryTab tab={{
                    memoryConfig: menu.memoryConfig,
                    onOpenLearn: menu.onOpenLearn,
                    isGlobalMemoryEnabled: menu.isGlobalMemoryEnabled,
                    onToggleGlobalMemory: menu.onToggleGlobalMemory,
                }} />
            );
        case 'strategies':
            return (
                <StrategiesTab tab={{
                    username: menu.username,
                    providerConfigs: menu.providerConfigs,
                    visionConfig: menu.visionConfig,
                    isStrategiesEnabled: menu.isStrategiesEnabled,
                    setIsStrategiesEnabled: menu.setIsStrategiesEnabled,
                    onOpenStrategyStudio: () => menu.onOpenLearn?.('skills'),
                }} />
            );
        case 'actions':
            return (
                <ActionsTab tab={{
                    username: menu.username,
                    loggedTrades: menu.loggedTrades,
                    onProfileRestored: menu.onProfileRestored,
                    onImportTrades: menu.onImportTrades,
                }} />
            );
        default:
            return null;
    }
};
