import { useEffect, useRef, useState } from 'react';

export type JournalTab = 'log' | 'records' | 'signals' | 'analytics';

/** Pages that no longer exist open the trades. */
const resolveTab = (tab: string): JournalTab =>
    tab === 'analytics' || tab === 'signals' || tab === 'records' ? tab : 'log';

/**
 * The open page. It is kept while the journal is hidden. The asked page opens when `asked` changes or when `openNonce`
 * goes up, but not just because the journal is shown again.
 */
export function useJournalTab(isVisible: boolean, asked: string, openNonce = 0): [JournalTab, (tab: JournalTab) => void] {
    const wanted = resolveTab(asked);
    const [active, setActive] = useState<JournalTab>(wanted);
    const last = useRef({ wanted, openNonce });

    useEffect(() => {
        if (!isVisible) return;
        if (last.current.wanted === wanted && last.current.openNonce === openNonce) return;
        last.current = { wanted, openNonce };
        setActive(wanted);
    }, [isVisible, wanted, openNonce]);

    return [active, setActive];
}
