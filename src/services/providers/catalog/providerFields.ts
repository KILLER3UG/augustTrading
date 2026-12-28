/** Small rules for single fields of a provider's configuration. */

import type { ProviderConfig, ProviderRetryPolicy } from '../../../types/provider';

export const sanitizeProviderId = (raw: string): string => {
    const cleaned = (raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    return cleaned || 'custom-provider';
};

export const parseRetryPolicy = (raw: unknown): ProviderRetryPolicy | undefined =>
    raw === 'default' || raw === 'aggressive' || raw === 'off' ? raw : undefined;

/** How often a request is tried in all, the first time included. */
export const retryAttemptsForPolicy = (policy?: ProviderRetryPolicy): number =>
    policy === 'off' ? 1 : policy === 'aggressive' ? 16 : 11;

/** Hides the keys before the configuration is shown or copied. */
export const redactProviderConfigsForView = (configs: readonly ProviderConfig[]): ProviderConfig[] =>
    configs.map(c => ({ ...c, apiKey: c.apiKey ? '•••••••• (redacted)' : '' }));
