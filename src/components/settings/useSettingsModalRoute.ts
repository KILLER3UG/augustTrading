import { useCallback, useEffect, useState } from 'react';
import type { JournalUIState } from '../../hooks/useJournalUI';
import { isSettingsSection, type SettingsTab } from './settingsSections';

/**
 * Where the Settings modal opens to. The four former surfaces (Journal,
 * Learning, Skills, Memory) are sections of the modal now, so every "open X"
 * door in the app — the skill-citation chip, an empty state's
 * `openSettingsSection`, the journal deep link, the Learn launcher — lands
 * through here. Lifted out of `App` (O-105) unchanged.
 */
export function useSettingsModalRoute(
    setIsSettingsMenuVisible: (visible: boolean) => void,
    openJournal: (tab: JournalUIState['tab']) => void,
) {
    /** The Settings modal's active section. */
    const [settingsSection, setSettingsSection] = useState<SettingsTab>('general');
    /** Which view the Learning section shows: the accuracy dashboard or the
     *  notebook browser (the folder cards' Open lands here). */
    const [learnViewTab, setLearnViewTab] = useState<'health' | 'memory'>('health');

    /** The skill library, which is its own surface (2026-11-08). Alt+3 and the
     *  Settings → Skills launcher still route through here, so the chord keeps
     *  its meaning: "my skill library". */
    const openSkills = useCallback((): void => {
        setSettingsSection('skills');
        setIsSettingsMenuVisible(true);
    }, [setSettingsSection, setIsSettingsMenuVisible]);

    /** Opens the modal at a section. */
    const openSettingsAt = useCallback((section: SettingsTab): void => {
        setSettingsSection(section);
        setIsSettingsMenuVisible(true);
    }, [setIsSettingsMenuVisible]);

    /** The Settings launcher's Learn door: the notebook and the library are
     *  SECTIONS of the modal now, so it opens the modal at the section (the
     *  notebook for folder cards). */
    const openLearn = useCallback((tab?: string): void => {
        setLearnViewTab(tab === 'memory' ? 'memory' : 'health');
        setSettingsSection(tab === 'skills' ? 'skills' : 'learn');
        setIsSettingsMenuVisible(true);
    }, [setIsSettingsMenuVisible]);

    const handleOpenJournal = useCallback((tab: JournalUIState['tab'] = 'log') => {
        openJournal(tab);
        // openJournal routes to the modal's journal section (the router
        // calls back into openSettingsSection); the flag keeps the modal
        // open, which is the whole destination now.
        setIsSettingsMenuVisible(true);
    }, [openJournal, setIsSettingsMenuVisible]);

    // Skill-citation chip tap: open the skill library so it mounts and
    // consumes the pending slug (the library listens for the same event when
    // it is already open).
    useEffect(() => {
        const onOpenSkill = (): void => {
            // The library is the Learning surface's Skills tab, so this lands
            // there — the same destination as the rail's Skills row and Alt+3,
            // not a third one.
            openSkills();
        };
        window.addEventListener('august:open-skill', onOpenSkill);
        return () => window.removeEventListener('august:open-skill', onOpenSkill);
    }, [openSkills]);

    // `openSettingsSection` (utils/askDesk): an empty state's "Import exchange
    // fills CSV" lands on Settings → Data, where the CSV importer lives. Only a
    // known section is honoured; anything else opens Settings where it was.
    useEffect(() => {
        const onOpenSettings = (ev: Event): void => {
            const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
            if (isSettingsSection(section)) setSettingsSection(section);
            setIsSettingsMenuVisible(true);
        };
        window.addEventListener('august:open-settings', onOpenSettings);
        return () => window.removeEventListener('august:open-settings', onOpenSettings);
    }, [setSettingsSection, setIsSettingsMenuVisible]);

    return {
        settingsSection, setSettingsSection, learnViewTab,
        openSettingsAt, openLearn, handleOpenJournal,
    };
}
