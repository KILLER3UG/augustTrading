/**
 * How the keys of AI providers are stored. On the desktop they are encrypted with the system's keyring and start with
 * "enc:v1:". The web and phone builds can't encrypt and store plain text.
 */

import type { ProviderConfig } from '../../types/provider';

const isEncrypted = (value: string): boolean => value.startsWith('enc:v1:');

const getCrypto = () => {
    const api = typeof window === 'undefined' ? undefined : window.electronAPI;
    return typeof api?.encryptSecret === 'function' && typeof api.decryptSecret === 'function'
        ? { encryptSecret: api.encryptSecret, decryptSecret: api.decryptSecret }
        : null;
};

/**
 * Encrypted keys that couldn't be opened since August started, by provider id. The stored text is the only copy of such a
 * key, and the keyring may refuse only for a while, so saving writes it back unless the trader entered a new key.
 */
const unopenedKeys = new Map<string, string>();

const decryptKey = async (stored: string): Promise<string> => {
    if (!isEncrypted(stored)) return stored;
    const crypto = getCrypto();
    if (!crypto) return stored;
    // The encrypted text must never go out as a key, so the key is empty. The provider then counts as not ready, and the
    // trader is asked for the key again.
    try {
        const decrypted = await crypto.decryptSecret(stored);
        if (decrypted) return decrypted;
        console.warn('[providerKeys] Failed to decrypt stored API key (OS keychain unavailable or rotated). Provider marked not ready — re-enter the key in Settings → Providers.');
    } catch (error) {
        console.warn('[providerKeys] API key decryption threw; provider marked not ready — re-enter the key in Settings → Providers.', error);
    }
    return '';
};

/** `plaintext` says that the key is stored readable, for example on Linux without a keyring. Settings shows it. */
const encryptKey = async (apiKey: string): Promise<{ value: string; plaintext: boolean }> => {
    if (!apiKey || isEncrypted(apiKey)) return { value: apiKey, plaintext: false };
    const crypto = getCrypto();
    if (!crypto) return { value: apiKey, plaintext: true };
    const encrypted = await crypto.encryptSecret(apiKey);
    if (encrypted) return { value: encrypted, plaintext: false };
    // Failing here would make every save fail on such a system.
    console.warn('[providerKeys] safeStorage unavailable — storing API key as plaintext.');
    return { value: apiKey, plaintext: true };
};

type KeyFields = Pick<ProviderConfig, 'apiKey' | 'apiKeyPlaintext'>;

export const openStoredKey = async (providerId: string, stored: string): Promise<KeyFields> => {
    const apiKey = await decryptKey(stored);
    if (apiKey) unopenedKeys.delete(providerId);
    else if (isEncrypted(stored)) unopenedKeys.set(providerId, stored);
    return { apiKey, apiKeyPlaintext: stored ? !isEncrypted(stored) : undefined };
};

export const sealKey = async (provider: ProviderConfig): Promise<ProviderConfig> => {
    const unopened = provider.apiKey ? undefined : unopenedKeys.get(provider.id);
    if (unopened !== undefined) return { ...provider, apiKey: unopened };
    const { value: apiKey, plaintext } = await encryptKey(provider.apiKey || '');
    unopenedKeys.delete(provider.id);
    return { ...provider, apiKey, apiKeyPlaintext: plaintext || undefined };
};

/** Forgets the kept keys of providers that were removed. */
export const keepKeysOf = (providerIds: ReadonlySet<string>): void => {
    for (const id of unopenedKeys.keys()) {
        if (!providerIds.has(id)) unopenedKeys.delete(id);
    }
};
