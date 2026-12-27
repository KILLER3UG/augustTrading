/**
 * Keeps the lists of models up to date. At the start and every 6 hours it asks each ready provider and adds new models
 * to local servers and empty lists. A click on Refresh makes a list match the provider: new ones are added and missing
 * ones removed, except those the trader set up. If a provider doesn't answer, its list stays.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ProviderConfig, type ModelRefreshOutcome } from '../types/provider';
import { discoverProviderModelCatalog } from '../services/infrastructure/ProviderConfigService';
import { getPreferenceObject, setPreferenceObject } from '../services/infrastructure/PreferencesService';
import {
    appendDiscoveredModels,
    mergeDiscoveredModels,
    mergeModelContextWindows,
    sameModelContextWindows,
    sortModelsFreeFirst,
} from '../utils/providerUtils';
import { findProviderPreset } from '../services/providers/modelCatalogCore';
import { isLocalBaseUrl } from '../../shared/providerRequestPolicy.cjs';

const LAST_SWEEP_KEY = 'model_catalog_sweep_v1';
/** Minimum gap between periodic background sweeps (6h) while app stays open. */
const SWEEP_INTERVAL_MS = 6 * 3_600_000;
/** When nobody answered, for example offline, it tries again sooner. */
const FAILURE_RETRY_MS = 15 * 60_000;

interface SweepState {
    lastSweepAt: number;
    /** True after a round in which nobody answered. */
    lastSweepFailed?: boolean;
}

const readSweepState = async (): Promise<SweepState> =>
    (await getPreferenceObject<SweepState>(LAST_SWEEP_KEY)) ?? { lastSweepAt: 0 };

interface RefreshModelsOptions {
    /** Only this provider (the menu's active one); all ready providers otherwise. */
    providerId?: string;
    /** Makes the lists match. Only for a click on Refresh. */
    matchProvider?: boolean;
}

interface UseModelCatalogRefreshResult {
    /** The user-triggered refresh: every ready provider's list matched to it. */
    refreshNow: () => Promise<ModelRefreshOutcome>;
    /** The explicit refresh with its options and an honest outcome. */
    refreshModels: (opts?: RefreshModelsOptions) => Promise<ModelRefreshOutcome>;
    /** True while a model discovery sweep is currently in progress. */
    isSweeping: boolean;
}

type ProviderUpdates = Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>;

type RefreshedProvider = Pick<ProviderConfig, 'baseUrl' | 'models' | 'selectedModel' | 'modelContextWindows' | 'modelOverrides' | 'providerPreset'>;

interface ProviderRefreshPlan {
    /** Null when nothing changed. */
    updates: ProviderUpdates | null;
    freshCount: number;
    removed: string[];
    keptByHand: string[];
}

/**
 * Did the trader set up this model? Settings then stores `inputTypes`. `isFree` only comes from the provider, and
 * built-in models have both.
 */
const isSetUpByHand = (provider: RefreshedProvider, id: string): boolean => {
    const saved = provider.modelOverrides?.[id];
    return saved?.inputTypes !== undefined && saved.isFree === undefined
        && !findProviderPreset(provider.providerPreset)?.defaultModels.some(m => m.id === id);
};

/**
 * What changes in one provider's list. The automatic round only adds, and only to a local server or an empty list. With
 * `matchProvider`, missing models are also removed. An empty answer, or only part of the list, removes nothing.
 */
export const planProviderRefresh = (
    provider: RefreshedProvider,
    catalog: { ids: string[]; windows?: Record<string, number>; partial?: boolean },
    opts: { matchProvider?: boolean } = {},
): ProviderRefreshPlan => {
    const discovered = catalog.ids;
    const offered = new Set(discovered);
    const canRemove = Boolean(opts.matchProvider) && !catalog.partial && discovered.length > 0;
    const unlisted = canRemove ? provider.models.filter(m => !offered.has(m)) : [];
    const keptByHand = unlisted.filter(m => isSetUpByHand(provider, m));
    const removed = unlisted.filter(m => !keptByHand.includes(m));
    const gone = new Set(removed);
    const kept = provider.models.filter(m => !gone.has(m));
    const nextModels = isLocalBaseUrl(provider.baseUrl)
        ? mergeDiscoveredModels(kept, discovered)
        : provider.models.length > 0
            ? (opts.matchProvider ? appendDiscoveredModels(kept, discovered) : provider.models)
            : sortModelsFreeFirst(discovered);
    const isUnchanged = provider.models.length === nextModels.length
        && provider.models.every((m, idx) => m === nextModels[idx]);
    const existing = new Set(provider.models);
    const freshCount = discovered.filter(m => !existing.has(m)).length;
    const nextWindows = mergeModelContextWindows(provider.modelContextWindows, catalog.windows ?? {});
    const windowsChanged = !sameModelContextWindows(provider.modelContextWindows, nextWindows);
    const report = { freshCount, removed, keptByHand };
    if (!((!isUnchanged && nextModels.length > 0) || windowsChanged)) return { updates: null, ...report };
    const updates: ProviderUpdates = isUnchanged ? {} : { models: nextModels };
    if (!isUnchanged && !nextModels.includes(provider.selectedModel)) {
        updates.selectedModel = nextModels[0] || '';
    }
    if (windowsChanged) updates.modelContextWindows = nextWindows;
    return { updates, ...report };
};

/** Does the refresh that is running also cover the new request? If not, the new one waits for it. */
export const refreshCovers = (running: RefreshModelsOptions, wanted: RefreshModelsOptions): boolean =>
    (!running.providerId || wanted.providerId === running.providerId)
    && (!wanted.matchProvider || Boolean(running.matchProvider));

export const useModelCatalogRefresh = (
    providerConfigs: ProviderConfig[],
    onUpdateProvider: (id: string, updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>) => Promise<void>,
): UseModelCatalogRefreshResult => {
    const configsRef = useRef(providerConfigs);
    configsRef.current = providerConfigs;
    const updateRef = useRef(onUpdateProvider);
    updateRef.current = onUpdateProvider;
    // A second request joins the running one, unless it wants more.
    const inFlightRef = useRef<{ promise: Promise<ModelRefreshOutcome>; covers: (o: RefreshModelsOptions) => boolean } | null>(null);
    const [isSweeping, setIsSweeping] = useState(false);

    const refreshModels = useCallback((opts: RefreshModelsOptions = {}): Promise<ModelRefreshOutcome> => {
        const running = inFlightRef.current;
        if (running) {
            return running.covers(opts)
                ? running.promise
                : running.promise.catch(() => undefined).then(() => refreshModels(opts));
        }
        const run = async (): Promise<ModelRefreshOutcome> => {
            setIsSweeping(true);
            window.dispatchEvent(new CustomEvent('august:model-refresh-start'));
            let successes = 0;
            let failed = 0;
            let freshCount = 0;
            const removed: string[] = [];
            const keptByHand: string[] = [];
            let cutOff = 0;
            try {
                const targets = configsRef.current.filter(
                    p => p.isEnabled && p.apiFormat !== 'local_cli' && (p.baseUrl || '').trim().length > 0 && ((p.apiKey || '').trim().length > 0 || isLocalBaseUrl(p.baseUrl))
                        && (!opts.providerId || p.id === opts.providerId),
                );
                const results = await Promise.allSettled(
                    targets.map(async provider => {
                        const catalog = await discoverProviderModelCatalog({
                            baseUrl: provider.baseUrl,
                            apiKey: provider.apiKey,
                            apiFormat: provider.apiFormat,
                        });
                        // The provider may have changed while waiting. Use it as it is now, and drop the answer if it
                        // is gone or has another address.
                        const now = configsRef.current.find(p => p.id === provider.id);
                        if (!now || now.baseUrl !== provider.baseUrl || now.apiKey !== provider.apiKey) return null;
                        const plan = planProviderRefresh(now, catalog, { matchProvider: opts.matchProvider });
                        if (plan.updates) await updateRef.current(provider.id, plan.updates);
                        return { ...plan, cutOff: Boolean(opts.matchProvider) && catalog.partial };
                    }),
                );
                results.forEach((r, i) => {
                    if (r.status === 'fulfilled') {
                        successes += 1;
                        freshCount += r.value?.freshCount ?? 0;
                        removed.push(...(r.value?.removed ?? []));
                        keptByHand.push(...(r.value?.keptByHand ?? []));
                        if (r.value?.cutOff) cutOff += 1;
                    } else {
                        failed += 1;
                        console.warn(`[useModelCatalogRefresh] Discovery failed for ${targets[i]?.name || targets[i]?.id}:`, r.reason);
                    }
                });
                // A provider-scoped refresh is not the periodic sweep: only a
                // full sweep moves the 6h clock.
                if (!opts.providerId) {
                    const totalFailure = targets.length > 0 && successes === 0;
                    await setPreferenceObject<SweepState>(LAST_SWEEP_KEY, { lastSweepAt: Date.now(), lastSweepFailed: totalFailure });
                }
            } finally {
                setIsSweeping(false);
                window.dispatchEvent(new CustomEvent('august:model-refresh-end', { detail: { successes, failed, freshCount, removed, keptByHand, cutOff } }));
            }
            return { successes, failed, freshCount, removed, keptByHand, cutOff };
        };
        const pending = run().finally(() => { inFlightRef.current = null; });
        inFlightRef.current = {
            promise: pending,
            covers: wanted => refreshCovers(opts, wanted),
        };
        return pending;
    }, []);

    /** The quiet background sweep: conservative, curated cloud rosters kept. */
    const sweep = useCallback(async (): Promise<void> => { await refreshModels(); }, [refreshModels]);
    const refreshNow = useCallback(() => refreshModels({ matchProvider: true }), [refreshModels]);

    useEffect(() => {
        let cancelled = false;

        // A little after the start, so that the page shows first.
        const boot = setTimeout(() => {
            if (!cancelled) {
                void sweep();
            }
        }, 3_000);

        // While the app remains open continuously, sweep periodically every 6h
        const interval = setInterval(async () => {
            const state = await readSweepState();
            const minGap = state.lastSweepFailed ? FAILURE_RETRY_MS : SWEEP_INTERVAL_MS;
            if (cancelled || Date.now() - state.lastSweepAt < minGap) return;
            await sweep();
        }, 60_000);

        // Event listener for manual refresh requests from model dropdowns
        const handleRefreshEvent = () => {
            if (!cancelled) {
                void sweep();
            }
        };
        window.addEventListener('august:refresh-models', handleRefreshEvent);

        return () => {
            cancelled = true;
            clearTimeout(boot);
            clearInterval(interval);
            window.removeEventListener('august:refresh-models', handleRefreshEvent);
        };
    }, [sweep]);

    return { refreshNow, refreshModels, isSweeping };
};
