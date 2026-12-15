import { useEffect } from 'react';
import type { AppSurface } from '../../hooks/useSurface';
import type { useToastActions } from '../shared/Toast';
import * as chatStore from '../../services/trade/chatStore';
import { setWorkspaceLayout, toggleWorkspaceLayoutPersisted } from '../../utils/workspaceLayout';
import { effortDialUp } from '../shared/effortDial';
import { nextEffortTier } from '../shared/effortScale';

export interface AppShortcutsInput {
    isAnalysisInProgress: boolean;
    handleCancelAnalysis: () => void;
    toast: ReturnType<typeof useToastActions>;
    isSettingsMenuVisible: boolean;
    isUserModalOpen: boolean;
    isWatchListVisible: boolean;
    setIsWatchListVisible: (visible: boolean) => void;
    setIsSettingsMenuVisible: (visible: boolean) => void;
    selectSurface: (next: AppSurface) => void;
    toggleNavRail: () => void;
    surface: AppSurface;
}

/**
 * The app-wide keyboard chords (Ctrl+K lives with the command bar in
 * `hooks/useCommandBar.ts`). Lifted out of `App` (O-105) unchanged.
 */
export function useAppShortcuts({
    isAnalysisInProgress, handleCancelAnalysis, toast,
    isSettingsMenuVisible, isUserModalOpen, isWatchListVisible, setIsWatchListVisible,
    setIsSettingsMenuVisible, selectSurface, toggleNavRail, surface,
}: AppShortcutsInput): void {
    // Esc cancels an in-progress analysis (including the debate phase). Never
    // fires while the user is typing in an input/textarea/contenteditable, and
    // never while an overlay is open — overlays close themselves on Esc (their
    // own keydown handlers), and one Esc must not both close an overlay AND
    // cancel a running analysis.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            const target = e.target as HTMLElement | null;
            const isTyping = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
            if (isTyping) return;
            const anyOverlayOpen = isSettingsMenuVisible || isUserModalOpen || isWatchListVisible;
            if (anyOverlayOpen) {
                // Overlays with their own document-level Esc handlers
                // (SettingsMenu, command palette, Journal, LiveMarket, dialogs)
                // close themselves. Close the gate-owned overlays here so one
                // Esc never both closes an overlay AND cancels a running
                // analysis — but never cancels while anything is open.
                if (isWatchListVisible) setIsWatchListVisible(false);
                return;
            }
            if (isAnalysisInProgress) {
                handleCancelAnalysis();
                toast.info('Analysis cancelled', 'Anything it had already produced stays in the chat.');
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, [isAnalysisInProgress, handleCancelAnalysis, toast, isSettingsMenuVisible, isUserModalOpen, isWatchListVisible, setIsWatchListVisible]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            // Ctrl/Cmd+, opens Settings — the platform convention the activity
            // rail advertises in its tooltip. It was advertised but never
            // bound, so the kbd hint was a dead affordance.
            if ((e.ctrlKey || e.metaKey) && e.key === ',') {
                e.preventDefault();
                setIsSettingsMenuVisible(true);
            }
            // Ctrl/Cmd+B collapses and expands the nav rail. Matches the reference
            // clients, and is checked BEFORE the Ctrl+B that the rich-text
            // surfaces would otherwise claim — nothing else in this app binds
            // it, but the composer does contain a focusable text field.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'b') {
                e.preventDefault();
                toggleNavRail();
            }
            // Ctrl/Cmd+Shift+E steps the composer's thinking tier (E-51 ruling
            // D-B). It fires ONLY while a panel with an Effort section is on
            // screen, and the key hint beside that label is printed in the same
            // commit for the same reason: a chord bound where nothing shows the
            // result is a key that lies about what it changes. A panel session
            // and a bot turn render no dial, so neither answers to this — see
            // components/shared/effortDial.ts.
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && effortDialUp() && e.key.toLowerCase() === 'e') {
                e.preventDefault();
                chatStore.setActiveEffort(nextEffortTier(chatStore.getActiveEffort()));
            }
            // Alt+1..6 jumps the nav-rail surfaces (Minara nav; Alt keeps
            // the browser/Electron Ctrl+number tab-switching intact).
            const SURFACE_KEYS: Record<string, AppSurface> = {
                '1': 'trade', '4': 'agents',
            };
            if (e.altKey && !e.ctrlKey && !e.metaKey && SURFACE_KEYS[e.key]) {
                e.preventDefault();
                selectSurface(SURFACE_KEYS[e.key]);
            }
            // Alt+D — the [Desk | Chat] layout toggle (owner ruling 1).
            if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'd' || e.key === 'D')) {
                e.preventDefault();
                setWorkspaceLayout(toggleWorkspaceLayoutPersisted());
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [selectSurface, setIsSettingsMenuVisible, toggleNavRail, surface]);
}
