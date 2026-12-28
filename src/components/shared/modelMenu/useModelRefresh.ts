import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefreshModelsFn } from '../../../types/provider';
import { refreshStatusText } from '../../../utils/modelRefreshStatus';

const STATUS_MS = 4_000;

interface ModelRefresh {
    refreshing: boolean;
    /** The result in one line. It goes away by itself. */
    status: string | null;
    clearStatus: () => void;
    refresh: () => Promise<void>;
}

/** Asks the providers for their newest models and says how it went. */
export const useModelRefresh = (onRefreshModels: RefreshModelsFn | undefined): ModelRefresh => {
    const [refreshing, setRefreshing] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const timerRef = useRef<number | null>(null);

    const stopTimer = useCallback((): void => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = null;
    }, []);
    useEffect(() => stopTimer, [stopTimer]);

    const clearStatus = useCallback((): void => {
        stopTimer();
        setStatus(null);
    }, [stopTimer]);

    const refresh = useCallback(async (): Promise<void> => {
        if (!onRefreshModels || refreshing) return;
        clearStatus();
        setRefreshing(true);
        let text: string;
        try {
            text = refreshStatusText(await onRefreshModels());
        } catch {
            text = refreshStatusText('error');
        }
        setRefreshing(false);
        setStatus(text);
        timerRef.current = window.setTimeout(clearStatus, STATUS_MS);
    }, [onRefreshModels, refreshing, clearStatus]);

    return { refreshing, status, clearStatus, refresh };
};
