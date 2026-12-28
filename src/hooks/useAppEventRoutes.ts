import { useEffect } from 'react';
import type { AppSurface } from './useSurface';
import type { useToastActions } from '../components/shared/Toast';
import { FORGED_PROPOSAL_EVENT } from '../services/tools/forgedTools/forgedToolStore';
import { AMENDMENT_EVENT } from '../services/learning/memoryAmendments';

/**
 * What happens on events that belong to the whole app. Those for Settings are in
 * `components/settings/useSettingsModalRoute.ts`, for the search in `components/shell/SearchDrawer.tsx`, and
 * `OPEN_TURN_EVENT` is in `hooks/useDeskNavigation.ts`.
 */
export function useAppEventRoutes({
    toast, handleJournalAutoRefresh, setIsSettingsMenuVisible, setSurface,
}: {
    toast: ReturnType<typeof useToastActions>;
    handleJournalAutoRefresh: () => void;
    setIsSettingsMenuVisible: (visible: boolean) => void;
    setSurface: (s: AppSurface) => void;
}): void {
    // A model proposed a tool or a correction. Show a message, because it waits in Settings.
    useEffect(() => {
        const onForged = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; name?: string }>).detail;
            toast.warning('New tool proposal', `${d?.name ?? 'A model'} proposed a desk tool — approve or retire it in Skills → Forged tools.`);
        };
        const onAmendment = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; fileName?: string }>).detail;
            toast.warning('Memory correction', `${d?.fileName ?? 'A file'} has a model-written correction — the before/after log and Undo are in Settings → Memory.`);
        };
        // The tool refresh_journal_review. The same as after a logged trade.
        const onJournalRefreshRequest = (): void => handleJournalAutoRefresh();
        window.addEventListener('august:journal-refresh', onJournalRefreshRequest);
        window.addEventListener(FORGED_PROPOSAL_EVENT, onForged);
        window.addEventListener(AMENDMENT_EVENT, onAmendment);
        return () => {
            window.removeEventListener('august:journal-refresh', onJournalRefreshRequest);
            window.removeEventListener(FORGED_PROPOSAL_EVENT, onForged);
            window.removeEventListener(AMENDMENT_EVENT, onAmendment);
        };
    // handleJournalAutoRefresh is stable (useJournalAutoRefresh), as in App.
    }, [toast, handleJournalAutoRefresh]);

    // Another page sends something to the chat. First open the chat page; the text follows in a second event
    // (utils/askDesk).
    useEffect(() => {
        const onGotoWorkspace = (): void => {
            setIsSettingsMenuVisible(false);
            setSurface('trade');
        };
        const onNavigateSurface = (e: Event): void => {
            const s = (e as CustomEvent<{ surface?: string }>).detail?.surface;
            if (s === 'trade' || s === 'agents' || s === 'settings') {
                setIsSettingsMenuVisible(s === 'settings');
                setSurface(s);
            }
        };
        const onCloseSettings = (): void => setIsSettingsMenuVisible(false);
        window.addEventListener('august:goto-workspace', onGotoWorkspace);
        window.addEventListener('august:navigate-surface', onNavigateSurface);
        window.addEventListener('august:close-settings', onCloseSettings);
        return () => {
            window.removeEventListener('august:goto-workspace', onGotoWorkspace);
            window.removeEventListener('august:navigate-surface', onNavigateSurface);
            window.removeEventListener('august:close-settings', onCloseSettings);
        };
    }, [setSurface, setIsSettingsMenuVisible]);
}
