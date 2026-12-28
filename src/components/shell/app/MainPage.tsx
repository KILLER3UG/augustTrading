import React from 'react';
import { groupDisplayName } from '../../../services/agents/agentRoster';
import { TradeOutcome } from '../../../types';
import SurfaceOutlet from '../SurfaceOutlet';
import { isDesktopShell } from '../../../services/infrastructure/runtimePlatform';
import type { AppParts } from './useApp';

/** The open page. The trading workspace gets all it can do from here. */
export const MainPage: React.FC<{ app: AppParts }> = ({ app }) => {
    const {
        toast, setIsWatchListVisible, utilityRailOpen, setUtilityRailOpen, providerConfigs, refreshModelCatalog,
        activeConversationId, messages, parkConversationRows, isGlobalMemoryEnabled, isStrategiesEnabled, surface,
        loggedTrades, registerScrollToMessage, isNavRailOpen, toggleNavRail, selectedChatModel, setSelectedChatModel,
        handleCancelAnalysis, activeUsername, bots, groups, setIsNewGroupOpen, renderGroupSurface, chartVerdict,
        handleToggleWatch, watchedSignals, watchOpenR, pinnedMessageIds, decisionCards, getAnalysisMessage,
        handleRunAnalysisFromChat, tradeBotThread, commitDockBotTurn, commitSoloChatTurn, ensureDockTurnConversation,
        startDockNewChat,
    } = app;
    return (
        <SurfaceOutlet
            surface={surface}
            onToggleNavRail={toggleNavRail}
            navRailExpanded={isNavRailOpen}
            isElectron={isDesktopShell()}
            workspace={{
                memoryEnabled: isGlobalMemoryEnabled,
                strategiesEnabled: isStrategiesEnabled,
                providers: providerConfigs,
                selectedChatModel,
                onSelectChatModel: setSelectedChatModel,
                onRefreshModels: refreshModelCatalog,
                activeUsername: activeUsername ?? undefined,
                botThreadRows: tradeBotThread,
                onBotTurnCommit: commitDockBotTurn,
                onSoloTurnCommit: commitSoloChatTurn,
                onSyncConversation: ensureDockTurnConversation,
                onParkConversationRows: parkConversationRows,
                conversationRows: messages,
                activeConversationId,
                onNewChat: startDockNewChat,
                onNewGroup: () => setIsNewGroupOpen(true),
                verdict: chartVerdict,
                bots,
                trades: loggedTrades,
                groups: groups.map(g => ({ id: g.id, name: groupDisplayName(g, bots) })),
                onRunAnalysis: (prompt, images) => handleRunAnalysisFromChat(prompt, images, true),
                onAnalysisError: (message) => toast.error(message),
                onStopRun: handleCancelAnalysis,
                getAnalysisMessage,
                decisionCards,
                registerScrollToMessage,
                onToggleWatch: handleToggleWatch,
                onOpenWatchList: () => setIsWatchListVisible(true),
                onToggleUtilityRail: () => setUtilityRailOpen(v => !v),
                utilityRailOpen,
                watchOpenCount: watchedSignals.filter(s => !s.outcome || s.outcome === TradeOutcome.PENDING).length,
                watchOpenR,
                pinnedMessageIds,
                renderGroupSurface,
            }}
        />
    );
};
