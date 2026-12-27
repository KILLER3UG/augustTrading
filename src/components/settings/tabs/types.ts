// What the tabs in Settings get from SettingsMenu. Here is what more than one tab needs; each tab adds its own. The
// names are the same as in SettingsMenuProps, or in SettingsMenu itself.
import type { LoggedTrade } from '../../../types';
import type { ProviderConfig } from '../../../types/provider';
import type { LearnTab } from '../../learn/LearnView';

/** Props consumed by more than one tab body. */
export interface SettingsTabProps {
    /** For the numbers in the journal and the profile. */
    loggedTrades?: LoggedTrade[];
    /** Active profile — prompts, strategies and backups are scoped per
     *  profile, and the Profile card names it. */
    username?: string;
    /** The providers, for choosing models and the counts in the profile. */
    providerConfigs?: ProviderConfig[];
    /** False while provider configs are still loading — avoids the
     *  "No providers configured" empty-state flash. */
    providerConfigsLoaded?: boolean;
    /** Opens the learning page, at a certain tab if given. */
    onOpenLearn?: (tab?: LearnTab) => void;
    /** The librarian's ProviderConfig — Models picks it, Memory names it. */
    memoryConfig?: ProviderConfig | null;
    /** Opens the skill library, which isn't part of Settings. */
    onOpenStrategyStudio?: () => void;
    /** The Settings → Memory switch: what the seat's memory tools may read and write this turn. */
    isGlobalMemoryEnabled?: boolean;
    onToggleGlobalMemory?: () => void;
}
