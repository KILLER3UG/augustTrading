import { useCallback, useEffect, useRef, useState } from 'react';

const NOTICE_MS = 3200;

/** A short message at the bottom of the chart. */
export const useChartNotice = (): [string | null, (message: string) => void] => {
    const [notice, setNotice] = useState<string | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const show = useCallback((message: string): void => {
        setNotice(message);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
    }, []);
    useEffect(() => () => window.clearTimeout(timer.current), []);
    return [notice, show];
};
