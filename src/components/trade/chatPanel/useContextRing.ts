import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderConfig } from '../../../types/provider';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { collectContextDiagnostic } from '../../../services/trade/diagnosticsRuntime';
import { computeContextRingUsage } from '../../../utils/uiFormatting';

/** How full the model's context is, for the ring in the message box. */
export const useContextRing = (entries: LiveEntry[], busy: boolean, provider: ProviderConfig | null, systemPrompt: () => string) => {
    // Counting tokens reads every message, so while an answer streams it runs every 1.5 s, not on each token.
    const entriesForRingRef = useRef(entries);
    entriesForRingRef.current = entries;
    const [contextRingTick, setContextRingTick] = useState(0);
    useEffect(() => {
        if (!busy) return;
        const id = window.setInterval(() => setContextRingTick(t => t + 1), 1500);
        return () => window.clearInterval(id);
    }, [busy]);
    const contextRingEntriesKey = busy ? entries.length : entries;
    return useMemo(() => {
        void contextRingTick;
        const diag = collectContextDiagnostic({
            systemPromptText: systemPrompt(),
            entries: entriesForRingRef.current,
            provider,
        });
        return computeContextRingUsage({ totalTokens: diag.totalTokens, windowTokens: diag.windowTokens });
    }, [contextRingEntriesKey, busy, contextRingTick, provider, systemPrompt]);
};
