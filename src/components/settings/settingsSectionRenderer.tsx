/**
 * The larger sections of Settings: journal, learning and skills. A function and not a component, because `SettingsMenu`
 * must see the `null` that means "this section is your own".
 */

import React from 'react';
import type { LoggedTrade } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import type { SettingsTab } from './SettingsMenu';
import type { JournalUIState } from '../../hooks/useJournalUI';
import { SurfaceSkeleton } from '../shell/SurfaceOutlet';

// Loaded only when opened, because it brings the charts with it.
const Journal = React.lazy(() => import('../journal/Journal').then(m => ({ default: m.Journal })));
const LearnView = React.lazy(() => import('../learn/LearnView'));
const SkillsLibrary = React.lazy(() => import('../skills/SkillsLibrary'));
const StrategyStudio = React.lazy(() => import('../dashboards/StrategyStudio'));

interface SettingsSectionContext {
    onClose: () => void;
    username: string | null;
    trades: LoggedTrade[];
    /* Journal */
    journalTab: JournalUIState['tab'];
    journalOpenNonce: number;
    onDeleteTrades: (ids: string[]) => void;
    onRestoreTrades: (trades: LoggedTrade[]) => void;
    onClearAllTrades: () => void;
    modelIdToName: Record<string, string>;
    onUpdateInsights: (ids: string[]) => void;
    isSummarizing: boolean;
    currentInsightIds: string[];
    /* Learning and skills */
    memoryConfig: ProviderConfig | null;
    isGlobalMemoryEnabled: boolean;
    setIsGlobalMemoryEnabled: (enabled: boolean) => void;
    learnViewTab: 'health' | 'memory';
    reviewSummary: string | null;
    reviewLoading: boolean;
    onRegenerateReview: () => void;
    providers: ProviderConfig[];
    skillFormatModel: string;
    currentRegime: string | undefined;
}

export const renderSettingsSection = (section: SettingsTab, ctx: SettingsSectionContext): React.ReactNode => {
    switch (section) {
        case 'journal':
            return <React.Suspense fallback={<SurfaceSkeleton />}>
                <Journal
                    isVisible
                    onClose={ctx.onClose}
                    initialTab={ctx.journalTab}
                    openNonce={ctx.journalOpenNonce}
                    username={ctx.username || undefined}
                    trades={ctx.trades}
                    onDeleteTrades={ctx.onDeleteTrades}
                    onRestoreTrades={ctx.onRestoreTrades}
                    onClearAllTrades={ctx.onClearAllTrades}
                    modelIdToName={ctx.modelIdToName}
                    onUpdateInsights={ctx.onUpdateInsights}
                    isSummarizing={ctx.isSummarizing}
                    currentInsightIds={ctx.currentInsightIds}
                />
            </React.Suspense>;
        case 'learn':
            return <React.Suspense fallback={<SurfaceSkeleton />}>
                <LearnView
                    username={ctx.username || 'default'}
                    trades={ctx.trades}
                    memoryConfig={ctx.memoryConfig}
                    isGlobalMemoryEnabled={ctx.isGlobalMemoryEnabled}
                    setIsGlobalMemoryEnabled={ctx.setIsGlobalMemoryEnabled}
                    tab={ctx.learnViewTab}
                    reviewSummary={ctx.reviewSummary}
                    reviewLoading={ctx.reviewLoading}
                    onRegenerateReview={ctx.onRegenerateReview}
                />
            </React.Suspense>;
        case 'skills':
            return <React.Suspense fallback={<SurfaceSkeleton />}>
                <LearnView
                    username={ctx.username || 'default'}
                    trades={ctx.trades}
                    memoryConfig={ctx.memoryConfig}
                    tab="skills"
                    renderSkills={() => (
                        <SkillsLibrary studio={(
                            <React.Suspense fallback={<SurfaceSkeleton />}>
                                <StrategyStudio
                                    trades={ctx.trades}
                                    username={ctx.username || undefined}
                                    memoryConfig={ctx.memoryConfig}
                                    providers={ctx.providers}
                                    formatModel={ctx.skillFormatModel}
                                    currentRegime={ctx.currentRegime}
                                />
                            </React.Suspense>
                        )} />
                    )}
                />
            </React.Suspense>;
        case 'memory':
            // The memory page belongs to SettingsMenu.
            return null;
        default:
            return null;
    }
};
