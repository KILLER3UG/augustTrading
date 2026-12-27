/** Which part of the journal is open. */

import { useState } from 'react';

/** Only `tab` is used. */
export interface JournalUIState {
    tab: 'log' | 'analytics';
}

export function useJournalUI() {
    const [selectedProbabilityMessageId, setSelectedProbabilityMessageId] = useState<string | null>(null);
    const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);

    return {
        selectedProbabilityMessageId, setSelectedProbabilityMessageId,
        copiedMessageId, setCopiedMessageId,
    };
}
