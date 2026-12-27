import { useState, useEffect, useCallback } from 'react';
import type { ElectronUpdateStatus as UpdateStatus } from '../types/electron';
import { APP_VERSION } from '../constants/version';
import { shouldShowUpdateButton } from '../utils/updateAvailability';

/** Updates of the desktop app. In a browser it does nothing. */
const IDLE_STATUS: UpdateStatus = {
    status: 'idle',
    progress: 0,
    version: null,
    error: null,
};

export function useAutoUpdate() {
    const [isElectron, setIsElectron] = useState(false);
    const [appVersion, setAppVersion] = useState<string | null>(APP_VERSION);
    const [updateStatus, setUpdateStatus] = useState<UpdateStatus>(IDLE_STATUS);

    useEffect(() => {
        // Detect if running in Electron
        const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
        if (!electronAPI) return;

        setIsElectron(true);

        // Get current app version
        void electronAPI.getVersion?.().then((v) => {
            if (v) setAppVersion(v);
        });

        // Subscribe to status updates from main process
        const unsubscribe = electronAPI.onUpdateStatus?.((status: UpdateStatus) => {
            setUpdateStatus(status);
        });

        // Fetch initial status
        void electronAPI.getUpdateStatus?.().then((status) => {
            if (status) setUpdateStatus(status);
        });

        return () => {
            if (typeof unsubscribe === 'function') unsubscribe();
        };
    }, []);

    const installUpdate = useCallback(async () => {
        const electronAPI = window.electronAPI;
        if (!electronAPI) return;
        await electronAPI.installUpdate?.();
    }, []);

    const checkForUpdates = useCallback(async () => {
        const electronAPI = window.electronAPI;
        if (!electronAPI) return;
        await electronAPI.checkForUpdates?.();
    }, []);

    const downloadUpdate = useCallback(async () => {
        const electronAPI = window.electronAPI;
        if (!electronAPI) return;
        await electronAPI.downloadUpdate?.();
    }, []);

    /** Restarts and installs. Safe to call more than once. */
    const quitNow = useCallback(() => {
        const electronAPI = window.electronAPI;
        if (!electronAPI) return;
        electronAPI.quitNow?.();
    }, []);

    return {
        isElectron,
        appVersion,
        updateStatus,
        isUpdateAvailable: shouldShowUpdateButton(updateStatus, appVersion),
        checkForUpdates,
        downloadUpdate,
        installUpdate,
        quitNow,
    };
}
