import { useEffect, useState } from 'react';
import { PROMPT_REGISTRY, type PromptRegistryEntry } from '../../../constants/promptRegistry';
import {
    getPromptOverrides,
    initPromptOverrides,
    resetAllPromptOverrides,
    resetPromptOverride,
} from '../../../services/infrastructure/PromptOverrideService';
import { useToastActions } from '../../shared/Toast';

/** The prompts that a user changed, by id. */
export function usePromptOverrides(username: string) {
    const toast = useToastActions();
    const [overrides, setOverrides] = useState<Record<string, string>>({});
    const [isLoading, setIsLoading] = useState(true);

    useEffect(() => {
        let cancelled = false;
        setIsLoading(true);
        initPromptOverrides(username).then(() => {
            if (cancelled) return;
            setOverrides(getPromptOverrides());
            setIsLoading(false);
        });
        return () => { cancelled = true; };
    }, [username]);

    const reset = async (entry: PromptRegistryEntry): Promise<void> => {
        await resetPromptOverride(entry.id, username);
        setOverrides(getPromptOverrides());
        toast.success('Prompt reset', `"${entry.name}" back to the built-in default.`);
    };

    const resetAll = async (): Promise<void> => {
        await resetAllPromptOverrides(username);
        setOverrides({});
        toast.success('Prompts reset', 'All prompts are back to their built-in defaults.');
    };

    return {
        isLoading,
        isEdited: (entry: PromptRegistryEntry): boolean => overrides[entry.id] !== undefined,
        textOf: (entry: PromptRegistryEntry): string => overrides[entry.id] ?? entry.fallback,
        // Only prompts that still exist, so that the button shows the right number.
        editedCount: PROMPT_REGISTRY.filter(entry => overrides[entry.id]?.trim()).length,
        reset,
        resetAll,
    };
}
