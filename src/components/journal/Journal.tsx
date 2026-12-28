import React, { useEffect, useState } from 'react';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import type { LoggedTrade, TradeOutcome } from '../../types';
import AnalyticsPage from './journalPage/AnalyticsPage';
import ExportButtons from './journalPage/ExportButtons';
import JournalTabs from './journalPage/JournalTabs';
import { useJournalTab } from './journalPage/useJournalTab';
import { useShownProfile } from './journalPage/useShownProfile';
import { JournalProfileBar } from './JournalProfileBar';
import SignalFeed from './SignalFeed';
import TradeLogContent from './TradeLog';
import TradeRecords from './TradeRecords';

interface JournalProps {
    isVisible: boolean;
    onClose: () => void;
    /** The page to open: the trades or the numbers. Unknown ones from an old link open the trades (useJournalTab). */
    initialTab: 'log' | 'analytics';
    /** Goes up with every openJournal, so that opening the same page again also works. */
    openNonce?: number;
    /** Active user — scopes per-user lookups (falls back to localStorage). */
    username?: string;

    trades: LoggedTrade[];
    onDeleteTrades: (ids: string[]) => void;
    /** Not used at present. */
    onClearAllTrades?: () => void;
    /** Puts deleted trades back. */
    onRestoreTrades?: (trades: LoggedTrade[]) => void;
    modelIdToName: Record<string, string>;
    onUpdateInsights: (ids: string[]) => void;
    isSummarizing?: boolean;
    currentInsightIds: string[];
    /** (i/n) progress for manual insight-generation loops. */
    insightProgress?: { done: number; total: number } | null;
    /** Correct a mis-logged outcome from the expanded card. */
    onUpdateOutcome?: (id: string, outcome: TradeOutcome) => void;
    /** Edit PnL (dollar + percent) from the expanded card. */
    onUpdatePnL?: (id: string, pnl: { pnlAmount?: number; pnlPercent?: number }) => void;
}

const counted = (n: number, word: string): string => `${n} ${n === 1 ? word : `${word}s`}`;

const JournalInner: React.FC<JournalProps> = ({
    isVisible, onClose, initialTab, openNonce, username, trades,
    onDeleteTrades, onClearAllTrades, onRestoreTrades, modelIdToName, onUpdateInsights, isSummarizing, currentInsightIds,
}) => {
    const [activeTab, setActiveTab] = useJournalTab(isVisible, initialTab, openNonce);
    /** One trade fills the page, so the title row and the tabs are hidden. */
    const [documentOpen, setDocumentOpen] = useState(false);
    const shown = useShownProfile({ username, trades, onDeleteTrades, onRestoreTrades, onUpdateInsights });
    const { activeUsername, profiles, selected } = shown;
    const isRecords = activeTab === 'records';

    useEffect(() => {
        if (activeTab !== 'log') setDocumentOpen(false);
    }, [activeTab]);
    useEscapeClose(isVisible, onClose);

    if (!isVisible) return null;

    return (
        <div className="flex flex-col h-full bg-surface-page overflow-hidden animate-fade-in" data-testid="journal-view">
            <div className="shrink-0 px-5 pt-7 pb-2 sm:px-8 flex items-start justify-between gap-4">
                <div className="min-w-0">
                    <h2 className="font-serif text-ui-display font-medium tracking-[-0.025em] text-zinc-100">Trade Log</h2>
                    {!documentOpen && (
                        <p className="text-ui-caption text-zinc-500 mt-2">
                            {isRecords
                                ? `${counted(shown.records.length, 'record')} · ${selected === 'all' ? `across ${counted(profiles.length, 'profile')}` : `profile: ${selected}`}`
                                : `${counted(shown.trades.length, 'trade')} · ${selected === 'all' ? `all profiles (${profiles.length})` : `profile: ${selected}`} · decisions, outcomes, and evidence`}
                        </p>
                    )}
                </div>
                {!documentOpen && !isRecords && (
                    <div className="shrink-0 flex items-center gap-2 pt-1">
                        <ExportButtons trades={shown.trades} />
                    </div>
                )}
            </div>
            {!documentOpen && (
                <div className="shrink-0 px-5 sm:px-8 pt-3 pb-4 space-y-3 border-b border-hairline">
                    <JournalTabs active={activeTab} onSelect={setActiveTab} />
                    <JournalProfileBar
                        profiles={profiles}
                        activeUsername={activeUsername}
                        selected={selected}
                        totalCount={(isRecords ? shown.allRecords : shown.allTrades).length}
                        countByProfile={isRecords ? shown.recordCounts : shown.tradeCounts}
                        onSelect={shown.select}
                    />
                </div>
            )}
            <div
                role="tabpanel"
                id={`journal-panel-${activeTab}`}
                aria-labelledby={`journal-tab-${activeTab}`}
                className="flex-1 overflow-hidden min-h-[480px]"
            >
                {activeTab === 'log' && (
                    <TradeLogContent
                        key={activeUsername}
                        trades={shown.trades}
                        onDeleteTrades={shown.deleteOwn}
                        onClearAllTrades={onClearAllTrades}
                        onRestoreTrades={shown.restoreOwn}
                        modelIdToName={modelIdToName}
                        onUpdateInsights={shown.updateOwnInsights}
                        isSummarizing={isSummarizing}
                        currentInsightIds={currentInsightIds}
                        username={shown.username}
                        onDocumentOpenChange={setDocumentOpen}
                    />
                )}
                {isRecords && (
                    <TradeRecords
                        username={shown.username}
                        trades={shown.storedTrades}
                        externalRecords={shown.records}
                        externalLoading={shown.loading}
                        externalWrite={shown.writeRecord}
                    />
                )}
                {activeTab === 'signals' && <SignalFeed user={shown.username} />}
                {activeTab === 'analytics' && <AnalyticsPage owner={activeUsername} username={shown.username} trades={shown.trades} />}
            </div>
        </div>
    );
};

export const Journal = React.memo(JournalInner);
