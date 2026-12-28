import type { ProviderConfig } from '../../../types/provider';
import { validateProviderUrl } from '../../../utils/providerUrlValidation';

interface MergedProviders {
    merged: ProviderConfig[];
    /** Had an address that isn't allowed, or no id. */
    dropped: number;
    /** Kept the key that is on this device. */
    grafted: number;
    /** Need their key again. */
    reentry: number;
}

/** '' without an address, null for one that isn't allowed. */
const checkedAddress = (provider: Partial<ProviderConfig> | undefined): string | null => {
    const url = typeof provider?.baseUrl === 'string' ? provider.baseUrl.trim() : '';
    if (!url) return '';
    const result = validateProviderUrl(url);
    return result.valid ? result.normalizedUrl : null;
};

const keyOf = (provider: Partial<ProviderConfig> | undefined): string =>
    typeof provider?.apiKey === 'string' ? provider.apiKey : '';

/**
 * The providers of a backup, with their keys where that is safe. A made-up backup could name a known provider with
 * another address and so send the trader's key there. So a key is only kept when the address is the same as now.
 */
export const mergeProviders = (backup: unknown[], current: ProviderConfig[]): MergedProviders => {
    const result: MergedProviders = { merged: [], dropped: 0, grafted: 0, reentry: 0 };
    for (const raw of backup) {
        const provider = raw as ProviderConfig;
        const address = checkedAddress(provider);
        if (!provider || typeof provider !== 'object' || typeof provider.id !== 'string' || address === null) {
            console.warn('[ExportService] Dropped an imported provider without an id or with an invalid address');
            result.dropped += 1;
            continue;
        }
        const known = current.find(item => item?.id === provider.id);
        const sameAddress = checkedAddress(known) === address;
        const baseUrl = address || provider.baseUrl;

        if (keyOf(provider).trim()) {
            const keepKey = !known || sameAddress;
            result.merged.push({ ...provider, baseUrl, ...(keepKey ? {} : { apiKey: '' }) });
            if (!keepKey) result.reentry += 1;
            continue;
        }
        // The usual case: backups are written without keys.
        const currentKey = keyOf(known);
        if (currentKey && address && sameAddress) {
            result.merged.push({ ...provider, baseUrl, apiKey: currentKey });
            result.grafted += 1;
        } else {
            result.merged.push({ ...provider, apiKey: '' });
            if (currentKey) result.reentry += 1;
        }
    }
    return result;
};
