/**
 * localCliProvider — runtime helpers and browser fail-closed transport for
 * allowlisted Local CLI Subscription Providers (`cli://claude`, `cli://codex`,
 * `cli://gemini`).
 *
 * ZERO HARDCODED MODELS: the trader enters whatever runtime model identifier
 * (or `default` for their CLI subscription default) they want in Settings.
 */

import type { ProviderConfig } from '../../types/provider';
import { ALLOWED_LOCAL_CLI_URLS } from '../../utils/providerUrlValidation';
import {
    invokeDetectLocalCliBackends,
    isLocalCliBridgeAvailable,
    type LocalCliBackendStatus,
} from '../../bridge/cliProviderBridge';

export type { LocalCliBackendStatus };

export interface LocalCliPresetMeta {
    id: 'claude' | 'codex' | 'gemini';
    label: string;
    baseUrl: 'cli://claude' | 'cli://codex' | 'cli://gemini';
    modelPlaceholder: string;
}

export const LOCAL_CLI_PRESETS: readonly LocalCliPresetMeta[] = Object.freeze([
    { id: 'claude', label: 'Claude CLI', baseUrl: 'cli://claude', modelPlaceholder: 'default (or any Claude CLI model id)' },
    { id: 'codex', label: 'Codex CLI', baseUrl: 'cli://codex', modelPlaceholder: 'default (or any Codex CLI model id)' },
    { id: 'gemini', label: 'Gemini CLI', baseUrl: 'cli://gemini', modelPlaceholder: 'default (or any Gemini CLI model id)' },
]);

export const isLocalCliUrl = (url: string): boolean =>
    ALLOWED_LOCAL_CLI_URLS.has(url.trim().replace(/\/+$/, '').toLowerCase());

/** Strict client-side model validation matching Rust `cli_provider::validate_model_arg`. */
export const isValidLocalCliModelId = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (trimmed.length > 80 || trimmed.startsWith('-')) return false;
    return /^[A-Za-z0-9._:/-]+$/.test(trimmed);
};

export const detectLocalCliBackends = async (): Promise<{
    desktopAvailable: boolean;
    backends: LocalCliBackendStatus[];
}> => {
    if (!isLocalCliBridgeAvailable()) {
        return { desktopAvailable: false, backends: [] };
    }
    const backends = await invokeDetectLocalCliBackends();
    return { desktopAvailable: true, backends };
};

/** Build a runtime ProviderConfig for an allowlisted Local CLI backend. */
export const buildLocalCliProviderConfig = (
    backend: Pick<LocalCliPresetMeta, 'id' | 'label' | 'baseUrl'>,
    runtimeModelId: string,
): Omit<ProviderConfig, 'id' | 'isBuiltIn'> => {
    const cleanModel = runtimeModelId.trim() || 'default';
    if (!isValidLocalCliModelId(cleanModel)) {
        throw new Error('Model ID may contain only letters, digits, ".", "_", ":", "/", and "-", and cannot start with "-".');
    }
    return {
        name: backend.label,
        apiKey: '',
        baseUrl: backend.baseUrl,
        apiFormat: 'local_cli',
        isEnabled: true,
        models: [cleanModel],
        selectedModel: cleanModel,
        providerPreset: `cli_${backend.id}`,
        modelOverrides: {
            [cleanModel]: {
                supportsTools: false,
                inputTypes: { text: true, image: false },
            },
        },
    };
};

/** Fallback transport when `apiFormat === 'local_cli'` is called outside the desktop shell. */
export const localCliWebFallbackTransport = async (
    config: ProviderConfig,
): Promise<string> => {
    if (!isLocalCliUrl(config.baseUrl)) {
        throw new Error(`Refusing unapproved local CLI target "${config.baseUrl}".`);
    }
    throw new Error(`${config.name || 'Local CLI provider'} requires the August desktop app (cannot run local CLIs from a browser tab).`);
};
