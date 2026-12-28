import { useCallback, useState } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { runNotebookReview } from '../../../services/learning/MemoryReviewService';
import { useToastActions } from '../../shared/Toast';
import { errorText } from './notebookRows';

/** Runs the memory model's review of the notebook when the trader asks for it. */
export const useNotebookReviewRun = (activeUser: string, memoryConfig: ProviderConfig | null | undefined, refresh: () => void) => {
    const toast = useToastActions();
    const [isReviewing, setIsReviewing] = useState(false);

    const runReview = useCallback(async () => {
        if (!memoryConfig?.apiKey) {
            toast.error('Pick a Memory model', 'Settings → Memory needs a provider before reviews can run.');
            return;
        }
        setIsReviewing(true);
        try {
            const wrote = await runNotebookReview(activeUser, memoryConfig);
            refresh();
            if (wrote) toast.success('Suggestions updated', 'The Memory model finished reviewing the notebook.');
            else toast.success('Review finished', 'No new suggestions this time.');
        } catch (e) {
            toast.error('Review failed', errorText(e));
        } finally {
            setIsReviewing(false);
        }
    }, [memoryConfig, activeUser, refresh, toast]);

    return { isReviewing, runReview };
};
