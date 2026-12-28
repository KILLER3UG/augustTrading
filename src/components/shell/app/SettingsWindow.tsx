import React from 'react';
import { renderSettingsSection } from '../../settings/settingsSectionRenderer';
import { LoadingFallback } from '../../shared/LoadingFallback';
import type { AppParts } from './useApp';

const SettingsMenu = React.lazy(() => import('../../settings/SettingsMenu'));

/** Settings. It is there from the start but hidden, so that it is already loaded when the trader opens it. */
export const SettingsWindow: React.FC<{ app: AppParts }> = ({ app }) => {
    const {
        isSettingsMenuVisible, setIsSettingsMenuVisible, isLoading, isSummaryInProgress, providerConfigs,
        providerConfigsLoaded, modelIdToName, handleUpdateProvider, handleAddCustomProvider, handleRemoveProvider,
        handleToggleProviderConfig, memoryConfig, isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
        isStrategiesEnabled, setIsStrategiesEnabled, customInstructions, setCustomInstructions,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled, summaryCharLimit, setSummaryCharLimit,
        useAlgorithmicSummary, setUseAlgorithmicSummary, useAlgorithmicInsights, setUseAlgorithmicInsights,
        effectiveMemoryConfig, visionConfig, journalTab, journalOpenNonce, settingsSection, setSettingsSection,
        learnViewTab, openLearn, handleOpenJournal, currentHybridData, loggedTrades, finalTradeSummary,
        skillFormatPair, currentInsightIds, activeUsername, handleSwitchUser, handleExportData, handleDeleteTrades,
        handleRestoreTrades, handleClearAllTrades, handleManualInsightsUpdate, handleRegenerateFinalSummary,
        handleImportTrades, loadUserData,
    } = app;
    /** Draws the sections that belong to the app: journal, learning, skills and memory. */
    const renderSection = (): React.ReactNode => renderSettingsSection(settingsSection, {
        onClose: () => setIsSettingsMenuVisible(false),
        username: activeUsername,
        trades: loggedTrades,
        journalTab,
        journalOpenNonce,
        onDeleteTrades: handleDeleteTrades,
        onRestoreTrades: handleRestoreTrades,
        onClearAllTrades: handleClearAllTrades,
        modelIdToName,
        onUpdateInsights: handleManualInsightsUpdate,
        isSummarizing: isSummaryInProgress,
        currentInsightIds,
        memoryConfig: effectiveMemoryConfig,
        isGlobalMemoryEnabled,
        setIsGlobalMemoryEnabled,
        learnViewTab,
        reviewSummary: finalTradeSummary,
        reviewLoading: isLoading,
        onRegenerateReview: handleRegenerateFinalSummary,
        providers: providerConfigs,
        skillFormatModel: skillFormatPair,
        currentRegime: currentHybridData?.regime?.regime,
    });

    return (
        <React.Suspense fallback={isSettingsMenuVisible ? <LoadingFallback variant="dialog" /> : null}>
            <SettingsMenu
                isVisible={isSettingsMenuVisible}
                onClose={() => setIsSettingsMenuVisible(false)}
                onAskAugust={() => setIsSettingsMenuVisible(false)}
                onOpenLearn={openLearn}
                summaryCharLimit={summaryCharLimit}
                onUpdateSummaryCharLimit={setSummaryCharLimit}
                useAlgorithmicSummary={useAlgorithmicSummary}
                onToggleAlgorithmicSummary={setUseAlgorithmicSummary}
                useAlgorithmicInsights={useAlgorithmicInsights}
                onToggleAlgorithmicInsights={setUseAlgorithmicInsights}
                onSwitchUser={handleSwitchUser}
                onExportData={handleExportData}
                username={activeUsername || undefined}
                onProfileRestored={(restoredUsername) => { loadUserData(restoredUsername); }}
                isHybridIntelligenceEnabled={isHybridIntelligenceEnabled}
                setIsHybridIntelligenceEnabled={setIsHybridIntelligenceEnabled}
                isStrategiesEnabled={isStrategiesEnabled}
                setIsStrategiesEnabled={setIsStrategiesEnabled}
                isGlobalMemoryEnabled={isGlobalMemoryEnabled}
                onToggleGlobalMemory={() => setIsGlobalMemoryEnabled(!isGlobalMemoryEnabled)}
                section={settingsSection}
                onSectionChange={setSettingsSection}
                renderSection={renderSection}
                memoryConfig={memoryConfig}
                customInstructions={customInstructions}
                setCustomInstructions={setCustomInstructions}
                providerConfigs={providerConfigs}
                providerConfigsLoaded={providerConfigsLoaded}
                visionConfig={visionConfig}
                onUpdateProvider={handleUpdateProvider}
                onAddCustomProvider={handleAddCustomProvider}
                onRemoveProvider={handleRemoveProvider}
                onToggleProviderConfig={handleToggleProviderConfig}
                loggedTrades={loggedTrades}
                onImportTrades={handleImportTrades}
                onOpenJournal={handleOpenJournal}
            />
        </React.Suspense>
    );
};
