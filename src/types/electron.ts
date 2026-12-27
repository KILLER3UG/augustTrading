/**
 * What the desktop app offers through `window.electronAPI`, except for talking to AI providers. The states of an
 * update:
 * idle: nothing happened yet
 * upToDate: checked, and this is the newest version
 * checking, available, downloading (see `progress`), downloaded
 * installing: the app is about to restart
 * error: it failed (see `error`)
 */
export interface ElectronUpdateStatus {
    status: 'idle' | 'checking' | 'available' | 'upToDate' | 'downloading' | 'downloaded' | 'installing' | 'error';
    progress: number;
    version: string | null;
    error: string | null;
    /** Download telemetry from the desktop updater (downloading phase). */
    bytesPerSecond?: number;
    transferred?: number;
    total?: number;
    /** GitHub release body (available/downloaded phases) — "What's new". */
    releaseNotes?: string | null;
    /** Epoch-ms of the last check that reached the release feed. */
    lastCheckedAt?: number | null;
}
