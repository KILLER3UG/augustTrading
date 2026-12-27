/**
 * agentSettingsHost — the settings App holds in React state, handed to the
 * agent settings tools (`agentSettings`). Everything else in Settings lives in
 * a store a service can read; these do not, so the mounted App registers a
 * reader here (`hooks/useAgentBridge`). It answers null until the trader's
 * profile has loaded: a value written before that would be overwritten by it.
 */
import type { CustomInstructionsMap } from '../../types/user';
import type { ProviderConfig } from '../../types/provider';

type Held<T> = readonly [value: T, set: (next: T) => void];

export interface AppSettings {
    hybridIntelligence: Held<boolean>;
    autoCapture: Held<boolean>;
    entryNotHitCapture: Held<boolean>;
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
