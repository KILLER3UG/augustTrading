import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { AutopilotResolution } from '../../services/ui/autopilotResolution';
import type { Conversation, CustomInstructionsMap, GlobalMemory, LoggedTrade, TradeSummary } from '../../types';
import type { ProviderConfig } from '../../types/provider';

type Setter<T> = Dispatch<SetStateAction<T>>;

/** What the loader fills in the app, and what it needs from it. */
export interface ProfileLoaderArgs {
    handleCancelAnalysis: () => void;
    providerConfigs: ProviderConfig[];

    setConversationHistory: Setter<Conversation[]>;
    setActiveConversationId: Setter<string | null>;
    setLoggedTrades: Setter<LoggedTrade[]>;
    setTradeSummaries: Setter<TradeSummary[]>;
    setFinalTradeSummary: Setter<string | null>;

    setGlobalMemory: Setter<GlobalMemory | undefined>;
    setIsGlobalMemoryEnabled: Setter<boolean>;
    setMemoryConfig: Setter<ProviderConfig | null>;
    setMemoryModel: Setter<string>;

    setActiveFrameworks: Setter<string[]>;
    setSummaryCharLimit: Setter<number>;
    setSummarizationProvider: Setter<string>;
    setSummarizationModel: Setter<string>;
    setVisionModel: Setter<string>;
    setUseAlgorithmicSummary: Setter<boolean>;
    setUseAlgorithmicInsights: Setter<boolean>;
    setIsStrategiesEnabled: Setter<boolean>;
    setCustomInstructions: Setter<CustomInstructionsMap>;
    setIsHybridIntelligenceEnabled: Setter<boolean>;
    setAutopilotResolutions: Setter<Record<string, AutopilotResolution>>;

    setIsLoading: Setter<boolean>;
    setActiveUsername: (username: string) => void;
    setExistingUsernames: Setter<string[]>;
    setIsUserModalOpen: (open: boolean) => void;
    toast: {
        error: (title: string, message?: string) => void;
        warning: (title: string, message?: string, durationMs?: number) => void;
    };
    /** True only while the data on screen belongs to the active profile. The automatic saving reads it and writes
     *  nothing otherwise. */
    profileReadyRef: MutableRefObject<boolean>;
}

/** Whether a newer load has started. Ask after every `await`: a load that goes on would write one profile's data into
 *  another. */
export type IsStale = () => boolean;
