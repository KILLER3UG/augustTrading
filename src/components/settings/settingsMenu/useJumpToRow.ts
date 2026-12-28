import { useEffect, useRef, useState } from 'react';
import type { SettingsTab } from '../settingsSections';

/** Scrolls to the row with a certain label and marks it for a moment. Gives the ref for the page and the function to jump. */
export const useJumpToRow = (isVisible: boolean, activeTab: SettingsTab) => {
    const contentRef = useRef<HTMLDivElement | null>(null);
    const [pendingJump, setPendingJump] = useState<string | null>(null);

    // The page loads when it is opened, so look for its row a few times, for about a second.
    useEffect(() => {
        if (!pendingJump || !isVisible) return;
        let attempts = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const find = (): void => {
            const pane = contentRef.current;
            const rows = pane
                ? Array.from(pane.querySelectorAll<HTMLElement>('[data-settings-row]'))
                : [];
            const needle = pendingJump.toLowerCase();
            const row = rows.find(r => (r.textContent || '').toLowerCase().includes(needle));
            if (row) {
                row.scrollIntoView({ block: 'center', behavior: 'smooth' });
                row.classList.add('motion-highlight');
                setTimeout(() => row.classList.remove('motion-highlight'), 600);
                setPendingJump(null);
                return;
            }
            attempts += 1;
            if (attempts < 12) timer = setTimeout(find, 80);
            else setPendingJump(null);
        };
        timer = setTimeout(find, 60);
        return () => { if (timer) clearTimeout(timer); };
    }, [pendingJump, activeTab, isVisible]);

    return { contentRef, jumpToRow: setPendingJump };
};
