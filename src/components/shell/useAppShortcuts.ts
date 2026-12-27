import { useEffect } from 'react';
import type { AppSurface } from '../../hooks/useSurface';
import type { useToastActions } from '../shared/Toast';
import * as chatStore from '../../services/trade/chatStore';
import { setWorkspaceLayout, toggleWorkspaceLayoutPersisted } from '../../utils/workspaceLayout';
import { effortDialUp } from '../shared/effortDial';
import { nextEffortTier } from '../shared/effortScale';

interface AppShortcutsInput {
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

/** The app's keyboard shortcuts. Ctrl+K is in hooks/useCommandBar.ts. */
export function useAppShortcuts({
    isAnalysisInProgress, handleCancelAnalysis, toast,
    isSettingsMenuVisible, isUserModalOpen, isWatchListVisible, setIsWatchListVisible,
    setIsSettingsMenuVisible, selectSurface, toggleNavRail, surface,
}: AppShortcutsInput): void {
    // Esc stops a running analysis, but not while someone types or a window is open; then it only closes the window.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            const target = e.target as HTMLElement | null;
            const isTyping = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
            if (isTyping) return;
            const anyOverlayOpen = isSettingsMenuVisible || isUserModalOpen || isWatchListVisible;
            if (anyOverlayOpen) {
                // These windows don't close themselves on Esc.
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
            // Ctrl/Cmd+, opens Settings.
            if ((e.ctrlKey || e.metaKey) && e.key === ',') {
                e.preventDefault();
                setIsSettingsMenuVisible(true);
            }
            // Ctrl/Cmd+B opens and closes the left column. Checked before a text field could use it.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'b') {
                e.preventDefault();
                toggleNavRail();
            }
            // Ctrl/Cmd+Shift+E changes the thinking effort, only while a composer shows it
            // (components/shared/effortDial.ts).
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
