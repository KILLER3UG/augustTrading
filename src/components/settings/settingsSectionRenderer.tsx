/**
 * settingsSections — the four former surfaces, rendered as sections of the
 * Settings modal. Extracted from App.tsx (plan O-105).
 *
 * Same components, same props — a section of the modal instead of a rail
 * route. Settings → Journal's launcher cards route to the JOURNAL SURFACE;
 * they used to call a handler that re-opened Settings at its own Journal tab
 * — a launcher loop the audit caught. One route now, the same one every other
 * affordance uses.
 *
 * A render FUNCTION, not a component, on purpose: `SettingsMenu` reads a
 * `null` return as "this section is the modal's own" (Memory) and falls
 * through to its own page. An element would never be null.
 *
 * The lazy declarations live HERE, next to the only place that mounts them.
 */

import React from 'react';
import type { LoggedTrade } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import type { SettingsTab } from './SettingsMenu';
import type { JournalUIState } from '../../hooks/useJournalUI';
import { SurfaceSkeleton } from '../shell/SurfaceOutlet';

// The Journal pulls recharts + react-virtuoso into its chunk — statically
// importing it put both on the startup path for a surface most users open
// after days of logging. Lazy-once like the other surfaces; the deep-link
// (hash router + openJournal) only mounts it, so Suspense below is enough.
const Journal = React.lazy(() => import('../journal/Journal').then(m => ({ default: m.Journal })));
const LearnView = React.lazy(() => import('../learn/LearnView'));
const SkillsLibrary = React.lazy(() => import('../skills/SkillsLibrary'));
const StrategyStudio = React.lazy(() => import('../dashboards/StrategyStudio'));

export interface SettingsSectionContext {
    onClose: () => void;
    username: string | null;
    trades: LoggedTrade[];
    /* ── Journal ─────────────────────────────────────────────────────────── */
    journalTab: JournalUIState['tab'];
    journalOpenNonce: number;
    onDeleteTrades: (ids: string[]) => void;
    onRestoreTrades: (trades: LoggedTrade[]) => void;
    onClearAllTrades: () => void;
    modelIdToName: Record<string, string>;
    onUpdateInsights: (ids: string[]) => void;
    isSummarizing: boolean;
    currentInsightIds: string[];
    /* ── Learning / Skills ───────────────────────────────────────────────── */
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
            // The modal renders its OWN Memory page here (the organized
            // behavior card + folder cards + entries index) — renderSection
            // returning null is the "this section is the modal's own"
            // signal the pane falls through on.
            return null;
        default:
            return null;
    }
};
