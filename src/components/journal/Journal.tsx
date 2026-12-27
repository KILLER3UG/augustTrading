import React, { useState, useEffect, useMemo, useRef } from 'react';
import TradeLogContent from './TradeLog';
import { WeeklyReviewCard } from './WeeklyReviewCard';
import { HarnessOptimizationCard } from './HarnessOptimizationCard';
import { askDesk } from '../../utils/askDesk';
import { MonthlyReportCard } from './MonthlyReportCard';
import SignalFeed from './SignalFeed';
import TradeRecords from './TradeRecords';
import {HistoryIcon, ChartBarIcon, FileSpreadsheet, FileText, BookOpen, TargetIcon} from '../shared/Icons';

import { exportTradesCSV, exportTradesHTML, exportTrainingDataJSONL } from '../../utils/reportExport';
import { LoggedTrade, TradeOutcome } from '../../types';
import { computeJournalStats } from '../../utils/journalAnalytics';
import { getActiveUsername } from '../../utils/activeUser';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { useMultiProfileTrades } from '../../hooks/useMultiProfileTrades';
import { JournalProfileBar } from './JournalProfileBar';

interface JournalProps {
    isVisible: boolean;
    onClose: () => void;
    /** The page to open: the trades or the numbers. Unknown ones from an old link open the trades (resolveTab). */
    initialTab: 'log' | 'analytics';
    /** Goes up with every openJournal, so that opening the same page again also works. */
    openNonce?: number;
    /** Active user — scopes per-user lookups (falls back to localStorage). */
    username?: string;

    // Trade Log Props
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

// Tab configuration
type TabId = 'log' | 'records' | 'signals' | 'analytics';

interface TabConfig {
    id: TabId;
    label: string;
    icon: React.ReactNode;
}

/** Pages that no longer exist open the trades. */
const resolveTab = (tab: string): TabId =>
    tab === 'analytics' || tab === 'signals' || tab === 'records' ? tab : 'log';

const TABS: TabConfig[] = [
    { id: 'log', label: 'History', icon: <HistoryIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'records', label: 'Records', icon: <BookOpen className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'signals', label: 'Signals', icon: <TargetIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
    { id: 'analytics', label: 'Stats', icon: <ChartBarIcon className="w-4 h-4 shrink-0" aria-hidden="true" /> },
];

/** The export buttons. */
const ExportTray: React.FC<{ trades: LoggedTrade[] }> = ({ trades }) => {
    const empty = trades.length === 0;
    const cls = 'inline-flex items-center gap-1.5 rounded-control border border-hairline bg-zinc-800/80 px-3 py-1.5 text-ui-xs font-semibold text-zinc-400 transition-colors hover:border-line hover:bg-zinc-700/70 hover:text-zinc-100 disabled:opacity-40';
    return (
        <>
            <button
                type="button"
                onClick={() => exportTradesCSV(trades)}
                disabled={empty}
                title={empty ? 'Log a trade to export' : 'Download trade log as CSV'}
                aria-label="Export trades as CSV"
                className={cls}
            >
                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                CSV
            </button>
            <button
                type="button"
                onClick={() => exportTradesHTML(trades)}
                disabled={empty}
                title={empty ? 'Log a trade to export' : 'Export the printable trade report (open it and print-to-PDF)'}
                aria-label="Export printable trade report"
                className={cls}
            >
                <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Report
            </button>
            <button
                type="button"
                onClick={() => exportTrainingDataJSONL(trades)}
                disabled={empty}
                title={empty ? 'Log a trade to export' : 'Export full leak-free AI training dataset (JSONL)'}
                aria-label="Export training dataset as JSONL"
                className={cls}
            >
                <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                JSONL
            </button>
        </>
    );
};

const JournalInner: React.FC<JournalProps> = ({
    isVisible, onClose, initialTab,
    openNonce, username,
    // Trade Log Pass-through
    trades, onDeleteTrades, onClearAllTrades, onRestoreTrades, modelIdToName, onUpdateInsights, isSummarizing, currentInsightIds,
}) => {
    const [activeTab, setActiveTab] = useState<TabId>(resolveTab(initialTab));
    const [documentOpen, setDocumentOpen] = useState(false);
    const [profileFilter, setProfileFilter] = useState<string>('all');

    useEffect(() => {
        if (activeTab !== 'log') setDocumentOpen(false);
    }, [activeTab]);

    // The active trader, or the one last stored.
    const activeUsername = username
        || (typeof localStorage !== 'undefined' ? (localStorage.getItem('last_active_user') || 'default') : 'default');

    const { profiles, allTrades, allRecords, rawTradesByProfile, loading: multiLoading, writeRecord } = useMultiProfileTrades(activeUsername, trades);
    const effectiveProfileFilter = profileFilter === 'all' || profiles.includes(profileFilter) ? profileFilter : 'all';
    const scopedTrades = useMemo(
        () => effectiveProfileFilter === 'all' ? allTrades : allTrades.filter(t => t.profileUsername === effectiveProfileFilter),
        [allTrades, effectiveProfileFilter],
    );
    const scopedRecords = useMemo(
        () => (effectiveProfileFilter === 'all'
            ? allRecords
            : allRecords.filter(r => r.profileUsername === effectiveProfileFilter).map((r, idx, arr) => ({ ...r, number: arr.length - idx }))),
        [allRecords, effectiveProfileFilter],
    );
    // Keep Training Archive / corpus writes strictly scoped to one profile's genuine stored trades.
    const archiveTargetUsername = effectiveProfileFilter === 'all' ? activeUsername : effectiveProfileFilter;
    const archiveTargetTrades = useMemo(
        () => rawTradesByProfile.get(archiveTargetUsername) ?? (archiveTargetUsername === activeUsername ? trades : []),
        [rawTradesByProfile, archiveTargetUsername, activeUsername, trades],
    );
    const activeOwnedIds = useMemo(() => new Set(trades.map(t => t.id)), [trades]);
    const lastDeletedIdsRef = useRef<Set<string>>(new Set());
    const handleScopedDelete = useMemo(
        () => (ids: string[]) => {
            const owned = ids.filter(id => activeOwnedIds.has(id));
            lastDeletedIdsRef.current = new Set(owned);
            if (owned.length > 0) onDeleteTrades(owned);
        },
        [activeOwnedIds, onDeleteTrades],
    );
    const handleScopedRestore = useMemo(
        () => onRestoreTrades
            ? (rows: LoggedTrade[]) => {
                const owned = rows.filter(r => lastDeletedIdsRef.current.has(r.id) && r.profileUsername === activeUsername);
                if (owned.length > 0) onRestoreTrades(owned);
            }
            : undefined,
        [onRestoreTrades, activeUsername],
    );
    const handleScopedInsights = useMemo(
        () => (ids: string[]) => {
            const owned = ids.filter(id => activeOwnedIds.has(id));
            if (owned.length > 0) onUpdateInsights(owned);
        },
        [activeOwnedIds, onUpdateInsights],
    );
    const countByProfile = useMemo(() => {
        const counts = new Map<string, number>();
        for (const p of profiles) counts.set(p, 0);
        const source = activeTab === 'records' ? allRecords : allTrades;
        for (const row of source) {
            const key = row.profileUsername || activeUsername;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
    }, [profiles, activeTab, allRecords, allTrades, activeUsername]);

    // Esc closes the overlay (the biggest navigation dead-end in the app).
    useEscapeClose(isVisible, onClose);

    // The last open page is remembered. `initialTab` counts when it changes, or when openNonce goes up, but not just
    // because the journal is shown again.
    const lastInitialTabRef = useRef<TabId>(resolveTab(initialTab));
    const lastOpenNonceRef = useRef<number>(openNonce ?? 0);
    useEffect(() => {
        if (!isVisible) return;
        const next = resolveTab(initialTab);
        const nonce = openNonce ?? 0;
        if (nonce !== lastOpenNonceRef.current) {
            lastOpenNonceRef.current = nonce;
            lastInitialTabRef.current = next;
            setActiveTab(next);
            return;
        }
        if (next !== lastInitialTabRef.current) {
            lastInitialTabRef.current = next;
            setActiveTab(next);
        }
    }, [isVisible, initialTab, openNonce]);

    // Roving-tabindex arrow navigation for the embedded tab strip.
    const tabListRef = useRef<HTMLDivElement>(null);
    const handleTabsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        const current = Math.max(0, TABS.findIndex(t => t.id === activeTab));
        const next = event.key === 'ArrowLeft'
            ? (current - 1 + TABS.length) % TABS.length
            : event.key === 'ArrowRight'
                ? (current + 1) % TABS.length
                : event.key === 'Home'
                    ? 0
                    : TABS.length - 1;
        setActiveTab(TABS[next].id);
        tabListRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
    };

    if (!isVisible) return null;

    const renderContent = () => (
        activeTab === 'log' ? (
            <TradeLogContent
                key={activeUsername}
                trades={scopedTrades}
                onDeleteTrades={handleScopedDelete}
                onClearAllTrades={onClearAllTrades}
                onRestoreTrades={handleScopedRestore}
                modelIdToName={modelIdToName}
                onUpdateInsights={handleScopedInsights}
                isSummarizing={isSummarizing}
                currentInsightIds={currentInsightIds}
                username={archiveTargetUsername}
                onDocumentOpenChange={setDocumentOpen}
            />
        ) : activeTab === 'records' ? (
            <TradeRecords
                username={archiveTargetUsername}
                trades={archiveTargetTrades}
                externalRecords={scopedRecords}
                externalLoading={multiLoading}
                externalWrite={writeRecord}
            />
        ) : activeTab === 'signals' ? (
            <SignalFeed user={archiveTargetUsername} />
        ) : activeTab === 'analytics' ? (
            <div className="h-full overflow-y-auto">
                <div className="p-6 sm:p-8 space-y-8">
                    <HarnessOptimizationCard username={activeUsername} />
                    <WeeklyReviewCard username={archiveTargetUsername} trades={scopedTrades} />
                    <MonthlyReportCard username={archiveTargetUsername} />
                    <JournalAnalyticsSummary trades={scopedTrades} username={archiveTargetUsername} />
                    {/* Asks the desk for these numbers; its card shows them exactly as the tools return them. */}
                    <section className="rounded-bubble border border-hairline bg-surface-panel/40 p-4" data-testid="journal-stats-ask">
                        <h3 className="text-ui-xs font-semibold text-zinc-500">Stats — ask the desk</h3>
                        <p className="mt-1 text-ui-dense text-zinc-400">
                            The desk renders win rate with its Wilson 95% CI, per-playbook attribution and the recent log as a card in the chat — the same numbers the tools return, never recomputed here.
                        </p>
                        <button
                            type="button"
                            data-testid="journal-stats-trigger"
                            onClick={() => askDesk('stats')}
                            className="mt-2.5 rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                        >
                            Ask the desk for my stats
                        </button>
                    </section>
                </div>
            </div>
        ) : null
    );

    return (
        <div className="flex flex-col h-full bg-surface-page overflow-hidden animate-fade-in" data-testid="journal-view">
            <div className="shrink-0 px-5 pt-7 pb-2 sm:px-8 flex items-start justify-between gap-4">
                <div className="min-w-0">
                    <h2 className="font-serif text-ui-display font-medium tracking-[-0.025em] text-zinc-100">Trade Log</h2>
                    {!documentOpen && (
                        <p className="text-ui-caption text-zinc-500 mt-2">
                            {activeTab === 'records'
                                ? `${scopedRecords.length} ${scopedRecords.length === 1 ? 'record' : 'records'} · ${effectiveProfileFilter === 'all' ? `across ${profiles.length} ${profiles.length === 1 ? 'profile' : 'profiles'}` : `profile: ${effectiveProfileFilter}`}`
                                : `${scopedTrades.length} ${scopedTrades.length === 1 ? 'trade' : 'trades'} · ${effectiveProfileFilter === 'all' ? `all profiles (${profiles.length})` : `profile: ${effectiveProfileFilter}`} · decisions, outcomes, and evidence`}
                        </p>
                    )}
                </div>
                {!documentOpen && activeTab !== 'records' && (
                    <div className="shrink-0 flex items-center gap-2 pt-1">
                        <ExportTray trades={scopedTrades} />
                    </div>
                )}
            </div>
            {!documentOpen && (
            <div className="shrink-0 px-5 sm:px-8 pt-3 pb-4 space-y-3 border-b border-hairline">
                <div ref={tabListRef} role="tablist" aria-label="Journal sections" onKeyDown={handleTabsKeyDown} className="flex items-center gap-2 overflow-x-auto custom-scrollbar">
                    {TABS.map((tab) => {
                        const isActive = activeTab === tab.id;
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                id={`journal-tab-${tab.id}`}
                                data-testid={`journal-tab-${tab.id}`}
                                aria-selected={isActive}
                                aria-controls={`journal-panel-${activeTab}`}
                                tabIndex={isActive ? 0 : -1}
                                onClick={() => setActiveTab(tab.id)}
                                className={`flex items-center gap-2 px-3.5 py-1.5 rounded-full text-ui-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                                    isActive
                                        ? 'bg-zinc-800 text-zinc-100 ring-1 ring-white/[0.06]'
                                        : 'text-zinc-500 hover:text-zinc-200 hover:bg-surface-panel'
                                }`}
                            >
                                <span className={isActive ? 'text-zinc-100' : 'text-zinc-500'}>{tab.icon}</span>
                                <span>{tab.label}</span>
                            </button>
                        );
                    })}
                </div>
                <JournalProfileBar
                    profiles={profiles}
                    activeUsername={activeUsername}
                    selected={effectiveProfileFilter}
                    totalCount={activeTab === 'records' ? allRecords.length : allTrades.length}
                    countByProfile={countByProfile}
                    onSelect={setProfileFilter}
                />
            </div>
            )}
            <div
                role="tabpanel"
                id={`journal-panel-${activeTab}`}
                aria-labelledby={`journal-tab-${activeTab}`}
                className="flex-1 overflow-hidden min-h-[480px]"
            >
                {renderContent()}
            </div>
        </div>
    );
};

const Stat: React.FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
  <div className="min-w-0">
    <div className="text-ui-xs first-letter:uppercase text-zinc-500 mb-1">{label}</div>
    <div className="text-ui-lg font-semibold text-zinc-100 truncate" title={value}>{value}</div>
    {sub && <div className="text-ui-dense text-zinc-500 truncate mt-0.5" title={sub}>{sub}</div>}
  </div>
);

const JournalAnalyticsSummary: React.FC<{ trades: LoggedTrade[]; username: string }> = ({ trades, username }) => {
  const stats = useMemo(() => computeJournalStats(trades), [trades]);
  // The skipped trades: how many were right to skip, and how many would have won.
  const [passCounts, setPassCounts] = useState<{ correct: number; missed: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const { loadPassRecords, correctPassCount, missedOpportunityCount } = await import('../../services/learning/passMining');
      const recs = await loadPassRecords(username || getActiveUsername());
      if (alive) setPassCounts({ correct: correctPassCount(recs), missed: missedOpportunityCount(recs) });
    })().catch(() => { /* counter-metric is best-effort */ });
    return () => { alive = false; };
  }, [trades.length, username]);
  if (stats.total === 0) return null;
  const top = stats.perStrategy[0];
  const decided = stats.wins + stats.losses;
  const openCount = trades.filter(t => t.outcome === TradeOutcome.PENDING).length;
  const winRateValue = decided > 0 ? `${stats.winRate}%` : '—';
  const winRateSub = openCount > 0
    ? `${stats.wins}W / ${stats.losses}L · ${openCount} open`
    : decided < stats.total
      ? `${stats.wins}W / ${stats.losses}L of ${decided} decided`
      : `${stats.wins}W / ${stats.losses}L of ${stats.total}`;
  return (
    <div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
      <Stat label="Win rate" value={winRateValue} sub={winRateSub} />
      <Stat label="Expectancy" value={`${stats.expectancyR > 0 ? '+' : ''}${stats.expectancyR}R`} sub={`avg win ${stats.avgWinR}R · avg loss ${stats.avgLossR}R`} />
      <Stat
        label="Streak"
        value={stats.currentStreak > 0 ? `${stats.currentStreak}W` : stats.currentStreak < 0 ? `${-stats.currentStreak}L` : '—'}
        sub={`best ${stats.bestWinStreak}W / ${-stats.bestLossStreak}L`}
      />
      <Stat label="Top strategy" value={top?.key ?? '—'} sub={top ? `${top.trades} trades · ${top.winRate}% WR` : undefined} />
      {/* Skips that were right can become a rule to avoid a setup. Missed wins are only counted; August is never taught to trade more. */}
      {passCounts && (passCounts.correct > 0 || passCounts.missed > 0) && (
        <Stat
          label="Passes"
          value={`${passCounts.correct} right / ${passCounts.missed} missed`}
          sub="skips resolved against post-skip price"
        />
      )}
    </div>
  );
};

export const Journal = React.memo(JournalInner);
