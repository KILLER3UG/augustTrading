/**
 * Three pages in one component; `tab` says which: Skills (the library), Memory (the notebook) and Learning (how well it
 * works). The playbooks aren't here, they have their own page.
 */

import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { TradeOutcome, type LoggedTrade } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import { listHarnessLessons } from '../../services/learning/harnessLessons';
import PatternMemoryCard from './PatternMemoryCard';
import MemoryTopicsCard from './MemoryTopicsCard';
import Disclosure from '../shared/Disclosure';
import { LoadingFallback } from '../shared/LoadingFallback';
import RightPanel from '../shell/RightPanel';
import { useRightPanel } from '../../hooks/useRightPanel';
import MemoryTopicPanel from './MemoryTopicPanel';

const MemoryFilesManager = lazy(() => import('./MemoryFilesManager'));
const HarnessLessonsBrowser = lazy(() =>
    import('../settings/HarnessLessonsBrowser').then(m => ({ default: m.HarnessLessonsBrowser })));
const LearningDashboard = lazy(() => import('../dashboards/LearningDashboard'));
const VersionHistoryDashboardLazy = lazy(() =>
    import('../dashboards/VersionHistoryDashboard').then(m => ({ default: m.VersionHistoryDashboard })));
const SessionUsagePanel = lazy(() => import('../settings/SessionUsagePanel'));
const DiagnosticsPanel = lazy(() =>
    import('../settings/DiagnosticsPanel').then(m => ({ default: m.DiagnosticsPanel })));
const NotebookWriteFailurePanel = lazy(() => import('./NotebookWriteFailurePanel'));
const DeclinePanel = lazy(() => import('./DeclinePanel'));

type LearnTab = 'skills' | 'memory' | 'health';

export type { LearnTab };

/** The panel with one memory entry. */
const MEMORY_TOPIC_DOCK = 'memory-topic';

const Fallback: React.FC = () => <LoadingFallback variant="panel" />;

interface LearnViewProps {
    username: string;
    trades: LoggedTrade[];
    /**
     * The switch for the shared memory, passed on to MemoryFilesManager, the only place that changes it. Without the
     * setter it isn't shown.
     */
    isGlobalMemoryEnabled?: boolean;
    setIsGlobalMemoryEnabled?: (enabled: boolean) => void;
    memoryConfig?: ProviderConfig | null;
    /** The skill library, passed in because it needs data this page doesn't have. */
    renderSkills?: () => React.ReactNode;
    /** The summary of the journal review. Without these the card still shows the stored text, but can't make a new one. */
    reviewSummary?: string | null;
    reviewLoading?: boolean;
    onRegenerateReview?: () => void;
    /** Which page to show. */
    tab: LearnTab;
}

const LearnView: React.FC<LearnViewProps> = ({
    username, trades, tab, isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
    memoryConfig = null, renderSkills, reviewSummary = null, reviewLoading = false,
    onRegenerateReview,
}) => {

    // The panel on the right
    const rightPanel = useRightPanel({ surface: 'learn', defaultWidth: 480, minWidth: 340, maxWidth: 760 });

    useEffect(() => {
        // Only `register`, which never changes. The object itself is new with every change of width.
        rightPanel.register({ id: MEMORY_TOPIC_DOCK, label: 'Entry' });
    }, [rightPanel.register]);

    // One memory entry
    const [topicFileId, setTopicFileId] = useState<string | null>(null);

    const openMemoryTopic = useCallback((fileId: string): void => {
        setTopicFileId(fileId);
        rightPanel.open(MEMORY_TOPIC_DOCK);
    }, [rightPanel]);

    const closePanel = useCallback((id: string): void => {
        rightPanel.close(id);
    }, [rightPanel]);

    const closedTradeCount = useMemo(
        () => trades.filter(t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS).length,
        [trades],
    );
    const lessonCount = useMemo(() => listHarnessLessons().length, []);
    const isZeroDataHealth = closedTradeCount === 0 && lessonCount === 0;

    return (
        <div className="flex h-full min-h-0 flex-col bg-surface-page" data-testid="learn-view">
            {/* `relative`, so that a closed panel keeps its scroll position without taking up room. */}
            <div className="relative flex min-h-0 flex-1">
                <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar">
                {tab === 'skills' && (
                    <div className="min-h-0 flex-1" data-testid="learn-skills">
                        {renderSkills ? renderSkills() : null}
                    </div>
                )}

                {tab === 'memory' && (
                    <div className="mx-auto w-full max-w-[860px] space-y-3 px-8 pb-10 pt-8" data-testid="learn-memory">
                        {/* The summary first, the files below it. */}
                            <PatternMemoryCard
                                trades={trades}
                                finalSummary={reviewSummary}
                                isLoading={reviewLoading}
                                onRegenerate={onRegenerateReview}
                            />
                            {/* Entries with a short text first, then the files. */}
                            <MemoryTopicsCard onOpenTopic={openMemoryTopic} />
                        {/* Only around the part that loads later, so that the rest shows at once. */}
                        <Suspense fallback={<Fallback />}>
                            <MemoryFilesManager
                                username={username}
                                memoryConfig={memoryConfig}
                                isGlobalMemoryEnabled={isGlobalMemoryEnabled}
                                setIsGlobalMemoryEnabled={setIsGlobalMemoryEnabled}
                            />
                        </Suspense>
                    </div>
                )}

                {tab === 'health' && (
                    <div className="mx-auto flex w-full max-w-[860px] flex-col gap-4 px-8 pb-10 pt-8">
                        <div data-testid="learn-signals">
                            <Suspense fallback={<Fallback />}>
                                <LearningDashboard trades={trades} username={username} />
                            </Suspense>
                        </div>

                        {/* Runtime telemetry & provider notes — tucked behind a collapsed disclosure until trades or lessons exist. */}
                        <div className="flex flex-col gap-3" data-testid="learn-system">
                            {isZeroDataHealth ? (
                                <Disclosure
                                    testId="learning-diagnostics-disclosure"
                                    label="Diagnostics & wire notes"
                                    summary={(
                                        <span className="flex items-center justify-between gap-4">
                                            <span className="min-w-0">
                                                <span className="block text-ui-caption font-semibold text-zinc-200">Diagnostics &amp; wire notes</span>
                                                <span className="mt-0.5 block text-ui-dense text-zinc-500">
                                                    System intelligence, session usage, and provider notes
                                                </span>
                                            </span>
                                        </span>
                                    )}
                                    summaryClassName="flex w-full items-center justify-between gap-4 rounded-bubble border border-hairline bg-surface-panel/50 px-4 py-3 text-left transition-colors hover:bg-zinc-800/40"
                                    bodyClassName="mt-3 space-y-3 animate-fade-in"
                                >
                                    <Suspense fallback={<Fallback />}>
                                        <HarnessLessonsBrowser />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <VersionHistoryDashboardLazy />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <SessionUsagePanel />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <DiagnosticsPanel />
                                    </Suspense>
                                </Disclosure>
                            ) : (
                                <>
                                    <Suspense fallback={<Fallback />}>
                                        <HarnessLessonsBrowser />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <VersionHistoryDashboardLazy />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <SessionUsagePanel />
                                    </Suspense>
                                    <Suspense fallback={<Fallback />}>
                                        <DiagnosticsPanel />
                                    </Suspense>
                                </>
                            )}
                            {/* Shown while the memory can't be saved. */}
                            <Suspense fallback={<Fallback />}>
                                <NotebookWriteFailurePanel />
                            </Suspense>
                            {/* The setups that were declined. Empty shows nothing. */}
                            <Suspense fallback={<Fallback />}>
                                <DeclinePanel />
                            </Suspense>
                        </div>
                    </div>
                )}

                </div>

                <RightPanel
                    presentation={rightPanel.presentation}
                    isResizing={rightPanel.isResizing}
                    width={rightPanel.width}
                    isActive={rightPanel.isOpen}
                    isHidden={!rightPanel.isOpen}
                    docks={rightPanel.docks}
                    openIds={rightPanel.openIds}
                    activeId={rightPanel.activeId}
                    onSelectDock={rightPanel.setActive}
                    onCloseDock={closePanel}
                    onResizeStart={rightPanel.startResize}
                    onResizeReset={rightPanel.resetWidth}
                    label="Learning panels"
                    testId="learn-right-panel"
                    className="border-l border-hairline bg-surface-panel lg:w-[var(--panel-w)]"
                >
                    {rightPanel.activeId === MEMORY_TOPIC_DOCK && topicFileId
                        ? <MemoryTopicPanel fileId={topicFileId}
                            username={username}
                            memoryConfig={memoryConfig}
                            onClose={() => closePanel(MEMORY_TOPIC_DOCK)} />
                        : null}
                    {/* The panel is open, but its entry no longer exists: say so. */}
                    {rightPanel.isOpen && rightPanel.activeId !== MEMORY_TOPIC_DOCK
                        ? <p className="p-4 text-ui-dense text-zinc-500">Nothing selected to read.</p>
                        : null}
                </RightPanel>
            </div>
        </div>
    );
};

export default React.memo(LearnView);
