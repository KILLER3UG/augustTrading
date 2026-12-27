import { useEffect, useRef } from 'react';
import type { ProviderConfig } from '../types/provider';
import type { useToastActions } from '../components/shared/Toast';
import { subscribeMemoryFilesChanged } from '../services/learning/notebook/saveNotebook';
import { runNotebookReview } from '../services/learning/MemoryReviewService';

/**
 * A notebook write schedules one review of the notebook, debounced 4s, on the
 * active memory model (or the first ready provider). Lifted out of `App`
 * (O-105) unchanged.
 */
export function useNotebookReviewTrigger(
    effectiveMemoryConfig: ProviderConfig | null,
    readyProviders: ProviderConfig[],
    toast: ReturnType<typeof useToastActions>,
): void {
    // Written during render on purpose (docs/engineering/conventions.md, "two
    // idioms that look like mistakes"): the debounced review reads the config
    // current when it FIRES, not when the subscription was made.
    const memoryConfigRef = useRef(effectiveMemoryConfig);
    memoryConfigRef.current = effectiveMemoryConfig;
    const readyProvidersRef = useRef(readyProviders);
    readyProvidersRef.current = readyProviders;

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribe = subscribeMemoryFilesChanged((username) => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                const config = memoryConfigRef.current || readyProvidersRef.current[0] || null;
                void runNotebookReview(username, config).then((wrote) => {
                    if (wrote) {
                        // NOT a misroute, verified: Settings → Memory carries an
                        // "Open the notebook" button (Alt+6) that routes to the
                        // Memory surface, which is where Suggestions renders. The
                        // signpost is the switches tab, the file is one hop on —
                        // the convention `tests/toolActions.test.tsx` pins.
                        toast.success('Memory reviewed', 'Open Suggestions in Settings → Memory.');
                    }
                }).catch((err) => {
                    console.warn('[MemoryReview] Notebook review failed:', err);
                });
            }, 4000);
        });
        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [toast]);
}
