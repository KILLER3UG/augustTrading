import { useCallback, useEffect, useState } from 'react';

/** Full-chart focus: the chat panel gives way to a small floating message box. */
export const useChartFocus = (chatLayout: boolean) => {
    const [chartFocus, setChartFocus] = useState(false);
    const toggleChartFocus = useCallback(() => setChartFocus(v => !v), []);
    const exitChartFocus = useCallback(() => setChartFocus(false), []);
    useEffect(() => {
        if (chatLayout && chartFocus) setChartFocus(false);
    }, [chatLayout, chartFocus]);
    // The command bar sends this event.
    useEffect(() => {
        const onToggle = (): void => setChartFocus(v => !v);
        window.addEventListener('august:toggle-chart-focus', onToggle);
        return () => window.removeEventListener('august:toggle-chart-focus', onToggle);
    }, []);
    useEffect(() => {
        if (!chartFocus) return;
        const onKey = (ev: KeyboardEvent): void => {
            if (ev.key === 'Escape') {
                const t = ev.target as HTMLElement | null;
                if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
                setChartFocus(false);
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [chartFocus]);
    return { chartFocus, toggleChartFocus, exitChartFocus };
};
