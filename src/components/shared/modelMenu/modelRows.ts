import { isLocalBaseUrl } from '../../../../shared/providerAddress.cjs';
import type { ProviderConfig } from '../../../types/provider';
import { isVisionModel } from '../../../utils/modelUtils';
import { resolveProviderModelLabel } from '../../../utils/providerUtils';

export interface ModelRow {
    /** `"<provider>::<model>"` */
    value: string;
    label: string;
    providerName: string;
    vision: boolean;
    starred: boolean;
    disabled: boolean;
    /** The context window as short text (`1M`, `200K`), or null when the provider gave none. */
    context: string | null;
}

interface RowOptions {
    starred: string[];
    disabledValues?: ReadonlySet<string>;
    /** Lowercase. Empty shows every model. */
    search?: string;
}

/** One row per model of these providers, the starred ones first. */
export const buildModelRows = (
    providers: ProviderConfig[],
    { starred, disabledValues, search = '' }: RowOptions,
): ModelRow[] => {
    const rows: ModelRow[] = [];
    for (const provider of providers) {
        for (const model of provider.models) {
            const value = `${provider.id}::${model}`;
            const label = resolveProviderModelLabel(provider, model);
            if (!model.toLowerCase().includes(search) && !label.toLowerCase().includes(search)) continue;
            if (isBareFreeEntry(model, label)) continue;
            const override = provider.modelOverrides?.[model];
            rows.push({
                value,
                label,
                providerName: provider.name,
                vision: isVisionModel(model, override),
                starred: starred.includes(value),
                disabled: disabledValues?.has(value) ?? false,
                context: compactTokens(override?.contextWindow ?? provider.modelContextWindows?.[model]),
            });
        }
    }
    return rows.sort((a, b) => Number(b.starred) - Number(a.starred));
};

/** Some gateways list an entry named only "Free", with no model behind it. */
const isBareFreeEntry = (modelId: string, label: string): boolean =>
    modelId.trim().toLowerCase() === 'free' || label.trim().toLowerCase() === 'free';

const compactTokens = (tokens?: number): string | null => {
    if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
    if (tokens >= 1_000_000) {
        const m = Math.round(tokens / 100_000) / 10;
        return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
    }
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
    return String(tokens);
};

/** `Local` for a server on this computer or network, `API` for all others. Decided by the address, not the name. */
export const providerKindLabel = (provider: Pick<ProviderConfig, 'baseUrl'>): 'Local' | 'API' =>
    (isLocalBaseUrl(provider.baseUrl) ? 'Local' : 'API');
