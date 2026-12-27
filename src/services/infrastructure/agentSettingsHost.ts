/**
 * Gives the agent settings tools access to the settings that only the running app has. The app registers itself in
 * `hooks/useAgentBridge`. Null until the profile has loaded, because loading would overwrite a change.
 */
import type { CustomInstructionsMap } from '../../types/user';
import type { ProviderConfig } from '../../types/provider';

type Held<T> = readonly [value: T, set: (next: T) => void];

export interface AppSettings {
    hybridIntelligence: Held<boolean>;
    globalMemory: Held<boolean>;
    strategyBooks: Held<boolean>;
    algorithmicSummary: Held<boolean>;
    algorithmicInsights: Held<boolean>;
    summaryCharLimit: Held<number>;
    customInstructions: Held<CustomInstructionsMap>;
    chatModel: Held<string>;
    providers: readonly ProviderConfig[];
    updateProvider: (id: string, updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>) => Promise<void>;
}

let read: () => AppSettings | null = () => null;
export const setAppSettingsSource = (source: () => AppSettings | null): void => { read = source; };

export const appSettings = (): AppSettings => {
    const held = read();
    if (!held) throw new Error('August has not loaded your profile yet: open August and try again in a moment');
    return held;
};
