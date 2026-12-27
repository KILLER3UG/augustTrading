/**
 * Which page is open, and the address that belongs to it. One effect reads the address and one writes it;
 * `applyingHashRef` stops the second while the first is at work, or they would call each other forever. The functions
 * that close windows come from outside, because useUIState owns those windows.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSurface, type AppSurface } from './useSurface';
import { parseAppHash, serializeAppHash } from '../utils/appHash';
import type { JournalUIState } from './useJournalUI';

interface SurfaceRouterOptions {
    isSettingsMenuVisible: boolean;
    setIsSettingsMenuVisible: (visible: boolean) => void;
    isWatchListVisible: boolean;
    setIsWatchListVisible: (visible: boolean) => void;
    /** Opens the journal, which is a section of Settings. */
    openSettingsSection?: (tab: 'journal') => void;
}

interface SurfaceRouter {
    surface: AppSurface;
    setSurface: (s: AppSurface) => void;
    journalTab: JournalUIState['tab'];
    setJournalTab: (tab: JournalUIState['tab']) => void;
    journalOpenNonce: number;
    openJournal: (tab?: JournalUIState['tab']) => void;
    handleSurfaceSelect: (next: AppSurface) => void;
}

export const useSurfaceRouter = (opts: SurfaceRouterOptions): SurfaceRouter => {
    const {
        isSettingsMenuVisible, setIsSettingsMenuVisible,
        isWatchListVisible, setIsWatchListVisible,
        openSettingsSection,
    } = opts;

    // Top-level surfaces chosen from the header's hamburger menu
    // (hooks/useSurface.ts). The trade surface is home.
    const { surface, setSurface } = useSurface();
    const [journalTab, setJournalTab] = useState<JournalUIState['tab']>('log');
    /** Goes up with every openJournal, so that opening the same page again also works. */
    const [journalOpenNonce, setJournalOpenNonce] = useState(0);
    const applyingHashRef = useRef(false);

    /** The one way to open the journal. */
    const openJournal = useCallback((tab: JournalUIState['tab'] = 'log'): void => {
        setJournalTab(tab);
        setJournalOpenNonce(n => n + 1);
        // The journal opens in Settings, so other windows close.
        setIsWatchListVisible(false);
        setSurface('trade');
        openSettingsSection?.('journal');
        setIsSettingsMenuVisible(true);
    }, [setSurface, setIsSettingsMenuVisible, setIsWatchListVisible, openSettingsSection]);

    /** Only the content changes, without an animation. */
    const handleSurfaceSelect = useCallback((next: AppSurface): void => {
        setSurface(next);
    }, [setSurface]);

    useEffect(() => {
        const apply = (): void => {
            const route = parseAppHash(window.location.hash);
            applyingHashRef.current = true;
            if (route.view === 'journal') {
                // The Journal is a section of the Settings modal now; the
                // deep link (and the old learning bookmark) land there.
                setJournalTab(route.tab || 'log');
                setSurface('trade');
                openSettingsSection?.('journal');
                setIsSettingsMenuVisible(true);
                setIsWatchListVisible(false);
            } else if (route.view === 'settings') {
                setIsSettingsMenuVisible(true);
                setIsWatchListVisible(false);
            } else if (route.view === 'watch') {
                setIsWatchListVisible(true);
                setIsSettingsMenuVisible(false);
            } else if (window.location.hash) {
                setIsSettingsMenuVisible(false);
                setIsWatchListVisible(false);
            }
            queueMicrotask(() => { applyingHashRef.current = false; });
        };
        apply();
        window.addEventListener('hashchange', apply);
        return () => window.removeEventListener('hashchange', apply);
    }, [setSurface, setIsSettingsMenuVisible, setIsWatchListVisible, openSettingsSection]);

    useEffect(() => {
        if (applyingHashRef.current) return;
        // The top window decides the address. #/journal also has the open page.
        const route = isSettingsMenuVisible
            ? { view: 'settings' as const }
                : isWatchListVisible
                    ? { view: 'watch' as const }
                    : { view: 'chat' as const };
        if (route.view === 'chat' && !window.location.hash) return;
        const next = serializeAppHash(route);
        if (window.location.hash !== next) {
            history.replaceState(null, '', next);
        }
    }, [surface, journalTab, isSettingsMenuVisible, isWatchListVisible]);

    return {
        surface, setSurface,
        journalTab, setJournalTab,
        journalOpenNonce,
        openJournal, handleSurfaceSelect,
    };
};
