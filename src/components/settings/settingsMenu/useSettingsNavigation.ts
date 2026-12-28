import { useCallback, useEffect, useRef, useState } from 'react';
import { isProviderReady } from '../../../utils/providerUtils';
import { routeSettingsTab, type SettingsTab } from '../settingsSections';
import type { SettingsMenuProps } from './settingsMenuProps';

type NavigationInput = Pick<SettingsMenuProps, 'isVisible' | 'section' | 'onSectionChange' | 'providerConfigs' | 'providerConfigsLoaded'>;

export interface SettingsNavigation {
    activeTab: SettingsTab;
    changeTab: (tab: SettingsTab) => void;
    /** Undefined when there is no page in that direction. */
    goBack: (() => void) | undefined;
    goForward: (() => void) | undefined;
}

/** The open page of Settings, and back and forward through the pages visited in this window. */
export const useSettingsNavigation = ({ isVisible, section, onSectionChange, providerConfigs, providerConfigsLoaded }: NavigationInput): SettingsNavigation => {
    const hasReadyProvider = (providerConfigs ?? []).some(isProviderReady);
    /** Without a usable provider nothing works, so the first page is the one to add it. */
    const firstTab: SettingsTab = hasReadyProvider ? 'general' : 'models';
    const [internalActiveTab, setInternalActiveTab] = useState<SettingsTab>(firstTab);
    const activeTab = section ?? internalActiveTab;
    // The own tab follows the app's, so that it is right if the app stops choosing one.
    useEffect(() => {
        if (section !== undefined) setInternalActiveTab(section);
    }, [section]);

    const firstTabChosenRef = useRef(false);
    /** The trader chose a page before the providers were loaded. */
    const explicitTabChosenRef = useRef(false);

    const changeTab = useCallback((id: SettingsTab): void => {
        explicitTabChosenRef.current = true;
        routeSettingsTab(id, onSectionChange, setInternalActiveTab);
    }, [onSectionChange]);

    // The providers load late, so the first page is chosen again once they are there, unless the trader was faster.
    useEffect(() => {
        if (!isVisible || !providerConfigsLoaded || firstTabChosenRef.current) return;
        firstTabChosenRef.current = true;
        if (!explicitTabChosenRef.current) setInternalActiveTab(firstTab);
    }, [isVisible, providerConfigsLoaded, firstTab]);

    const [history, setHistory] = useState<{ stack: SettingsTab[]; index: number }>(() => ({ stack: [activeTab], index: 0 }));
    /** Set before going back or forward, so that this doesn't count as a new visit. */
    const historyNavigationRef = useRef(false);
    useEffect(() => {
        if (historyNavigationRef.current) {
            historyNavigationRef.current = false;
            return;
        }
        setHistory(prev => {
            const base = prev.stack.slice(0, prev.index + 1);
            if (base[base.length - 1] === activeTab) return prev;
            return { stack: [...base, activeTab], index: base.length };
        });
    }, [activeTab]);

    const goTo = (index: number): (() => void) | undefined => {
        const tab = history.stack[index];
        if (tab === undefined) return undefined;
        return () => {
            historyNavigationRef.current = true;
            setHistory({ ...history, index });
            routeSettingsTab(tab, onSectionChange, setInternalActiveTab);
        };
    };

    return { activeTab, changeTab, goBack: goTo(history.index - 1), goForward: goTo(history.index + 1) };
};
