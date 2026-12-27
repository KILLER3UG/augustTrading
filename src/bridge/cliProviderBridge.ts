/**
 * Asks the desktop app which AI command lines are installed (`src-tauri/src/commands/cli_provider.rs`). Requests to
 * them go through `window.electronAPI.providerChat`, like all others.
 */

import { isTauriRuntime } from './tauriBridge';

export interface LocalCliCapabilities {
    streaming: boolean;
    toolCalling: boolean;
    vision: boolean;
}

export interface LocalCliBackendStatus {
    id: 'claude' | 'codex' | 'gemini';
    label: string;
    baseUrl: 'cli://claude' | 'cli://codex' | 'cli://gemini';
    installed: boolean;
    authDetected: boolean;
    authHint: string;
    capabilities: LocalCliCapabilities;
}

export const isLocalCliBridgeAvailable = (): boolean => isTauriRuntime();

export const invokeDetectLocalCliBackends = async (): Promise<LocalCliBackendStatus[]> => {
    if (!isTauriRuntime()) return [];
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<{ ok: boolean; backends?: LocalCliBackendStatus[] }>('cli_provider_detect');
    return res?.ok && Array.isArray(res.backends) ? res.backends : [];
};
