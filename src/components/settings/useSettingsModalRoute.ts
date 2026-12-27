import { useCallback, useEffect, useState } from 'react';
import type { JournalUIState } from '../../hooks/useJournalUI';
import { isSettingsSection, type SettingsTab } from './settingsSections';

/** Opens Settings at a certain section, from anywhere in the app. */
export function useSettingsModalRoute(
    setIsSettingsMenuVisible: (visible: boolean) => void,
    openJournal: (tab: JournalUIState['tab']) => void,
) {
    /** The Settings modal's active section. */
    const [settingsSection, setSettingsSection] = useState<SettingsTab>('general');
    /** What the learning section shows: the accuracy or the notebook. */
    const [learnViewTab, setLearnViewTab] = useState<'health' | 'memory'>('health');

    /** Opens the skill library, also by Alt+3. */
    const openSkills = useCallback((): void => {
        setSettingsSection('skills');
        setIsSettingsMenuVisible(true);
    }, [setSettingsSection, setIsSettingsMenuVisible]);

    /** Opens the modal at a section. */
    const openSettingsAt = useCallback((section: SettingsTab): void => {
        setSettingsSection(section);
        setIsSettingsMenuVisible(true);
    }, [setIsSettingsMenuVisible]);

    /** Opens the learning section, or the notebook. */
    const openLearn = useCallback((tab?: string): void => {
        setLearnViewTab(tab === 'memory' ? 'memory' : 'health');
        setSettingsSection(tab === 'skills' ? 'skills' : 'learn');
        setIsSettingsMenuVisible(true);
    }, [setIsSettingsMenuVisible]);

    const handleOpenJournal = useCallback((tab: JournalUIState['tab'] = 'log') => {
        openJournal(tab);
        // The journal is a section of Settings, so Settings must be open.
        setIsSettingsMenuVisible(true);
    }, [openJournal, setIsSettingsMenuVisible]);

    // A click on a skill opens the library, which then shows that skill.
    useEffect(() => {
        const onOpenSkill = (): void => {
            // The same page as Alt+3.
            openSkills();
        };
        window.addEventListener('august:open-skill', onOpenSkill);
        return () => window.removeEventListener('august:open-skill', onOpenSkill);
    }, [openSkills]);

    // Opens a section by its name; an unknown one opens Settings where it was.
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
