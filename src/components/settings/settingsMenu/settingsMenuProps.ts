import type { JournalUIState } from '../../../hooks/useJournalUI';
import type { LoggedTrade } from '../../../types';
import type { ApiFormat, ModelOverride, ProviderConfig, ProviderRetryPolicy } from '../../../types/provider';
import type { CustomInstructionsMap } from '../../../types/user';
import type { LearnTab } from '../../learn/LearnView';
import type { SettingsTab } from '../settingsSections';

export interface SettingsMenuProps {
    isVisible: boolean;
    onClose: () => void;
    /** After a question in the field below: the app closes Settings, so that the trader sees the answer in the chat. */
    onAskAugust?: () => void;

    /** The open section. Without it, Settings remembers its own. */
    section?: SettingsTab;
    onSectionChange?: (tab: SettingsTab) => void;
    /** Draws the sections that belong to the app (journal, learning, skills). Null means one of the tabs here. */
    renderSection?: () => React.ReactNode;

    /** The active trader. */
    username?: string;
    onSwitchUser?: () => void;
    onExportData?: () => Promise<void> | void;
    /** After a restored backup replaced the profile. */
    onProfileRestored?: (username: string) => void;

    isHybridIntelligenceEnabled: boolean;
    onToggleHybridIntelligence?: () => void;
    setIsHybridIntelligenceEnabled?: (enabled: boolean) => void;
    isStrategiesEnabled?: boolean;
    setIsStrategiesEnabled?: (enabled: boolean) => void;
    customInstructions: CustomInstructionsMap;
    setCustomInstructions: (instructions: CustomInstructionsMap) => void;

    /** The provider and model that keep the memory. */
    memoryConfig?: ProviderConfig | null;
    isGlobalMemoryEnabled?: boolean;
    onToggleGlobalMemory?: () => void;

    /** Opens the learning page, on a certain tab if given. The review lists and the notebook are there. */
    onOpenLearn?: (tab?: LearnTab) => void;
    onOpenJournal?: (tab?: JournalUIState['tab']) => void;
    /** Also for the number at "Trade Log" in the menu. */
    loggedTrades?: LoggedTrade[];
    /** Adds the fills of an exchange file, without those that are already logged. */
    onImportTrades?: (trades: LoggedTrade[]) => void | Promise<void>;
    summaryCharLimit?: number;
    onUpdateSummaryCharLimit?: (limit: number) => void;
    useAlgorithmicSummary?: boolean;
    onToggleAlgorithmicSummary?: (enabled: boolean) => void;
    useAlgorithmicInsights?: boolean;
    onToggleAlgorithmicInsights?: (enabled: boolean) => void;

    /**
     * The model for reading pictures: the active one from the composer, else the conversation's older choice, else the
     * first that is ready.
     */
    visionConfig?: ProviderConfig | null;
    providerConfigs?: ProviderConfig[];
    /** False while the providers load, so that "No providers configured" doesn't flash up. */
    providerConfigsLoaded?: boolean;
    onUpdateProvider?: (id: string, updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>) => Promise<void>;
    onAddCustomProvider?: (provider: { id?: string; name: string; baseUrl: string; apiKey: string; apiFormat: ApiFormat; models?: string[]; selectedModel?: string; modelOverrides?: Record<string, ModelOverride>; retryPolicy?: ProviderRetryPolicy; providerPreset?: string }) => Promise<void>;
    onRemoveProvider?: (id: string) => Promise<void>;
    onToggleProviderConfig?: (id: string) => Promise<void>;
}
