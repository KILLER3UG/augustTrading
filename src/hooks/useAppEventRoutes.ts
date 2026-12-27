import { useEffect } from 'react';
import type { AppSurface } from './useSurface';
import type { useToastActions } from '../components/shared/Toast';
import { FORGED_PROPOSAL_EVENT } from '../services/tools/toolForge';
import { AMENDMENT_EVENT } from '../services/learning/memoryAmendments';

/**
 * The app-level window events that are not owned by one surface, and where
 * each one lands. (The Settings doors — `august:open-skill` and
 * `august:open-settings` — live with the modal's route in
 * `components/settings/useSettingsModalRoute.ts`; `august:open-search` with
 * the drawer in `components/shell/SearchDrawer.tsx`; `OPEN_TURN_EVENT` with
 * the desk openers in `hooks/useDeskNavigation.ts`.) Lifted out of `App`
 * (O-105) unchanged.
 */
export function useAppEventRoutes({
    toast, handleJournalAutoRefresh, setIsSettingsMenuVisible, setSurface,
}: {
    toast: ReturnType<typeof useToastActions>;
    handleJournalAutoRefresh: () => void;
    setIsSettingsMenuVisible: (visible: boolean) => void;
    setSurface: (s: AppSurface) => void;
}): void {
    // ToolForge + memory amendments: models can PROPOSE mid-debate; the
    // user only sees them in Settings, so surface each arrival as a toast
    // (the tool result already tells the model it landed as a candidate).
    useEffect(() => {
        const onForged = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; name?: string }>).detail;
            toast.warning('New tool proposal', `${d?.name ?? 'A model'} proposed a desk tool — approve or retire it in Skills → Forged tools.`);
        };
        const onAmendment = (e: Event): void => {
            const d = (e as CustomEvent<{ id?: string; fileName?: string }>).detail;
            toast.warning('Memory correction', `${d?.fileName ?? 'A file'} has a model-written correction — the before/after log and Undo are in Settings → Memory.`);
        };
        // GAP-b: the refresh_journal_review desk tool reaches this through the
        // event — the SAME debounced regeneration a logged trade triggers.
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

    // The record surfaces' desk doors (P-5/P-6): a tap anywhere switches the
    // shell to the workspace first — the dock only mounts there — and the
    // delayed second event (utils/askDesk) reaches the mounted panel.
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
