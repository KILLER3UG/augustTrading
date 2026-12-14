/**
 * useModelCatalogRefresh — keeps every provider's model list fresh so all
 * model dropdowns (composer selector, bot dialog, team seats)
 * show the provider's CURRENT catalog without anyone visiting Settings.
 *
 * Design: a quiet background sweep keyed on a persisted last-checked
 * timestamp. On app boot (and every 6h while the app stays open) each
 * ready provider's /models endpoint is queried; discovered ids are merged
 * (never removed — manual additions and orderings survive) straight into
 * the provider config through the same onUpdateProvider path Settings
 * uses, so React state, Preferences, and every dropdown re-derive from
 * one source of truth. Failures are silent (offline / no /models
 * endpoint) — the existing list stays authoritative until a sweep
 * succeeds.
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
import { isLocalBaseUrl } from '../../shared/providerRequestPolicy.cjs';

const LAST_SWEEP_KEY = 'model_catalog_sweep_v1';
/** Minimum gap between periodic background sweeps (6h) while app stays open. */
const SWEEP_INTERVAL_MS = 6 * 3_600_000;
/** After a sweep where EVERY provider failed (e.g. the app booted
 *  offline), retry sooner instead of waiting out the full 6h. */
const FAILURE_RETRY_MS = 15 * 60_000;

interface SweepState {
    lastSweepAt: number;
    /** Set when a sweep ran but produced zero successes — the next
     *  eligible sweep uses FAILURE_RETRY_MS instead of the full 6h. */
    lastSweepFailed?: boolean;
}

const readSweepState = async (): Promise<SweepState> =>
    (await getPreferenceObject<SweepState>(LAST_SWEEP_KEY)) ?? { lastSweepAt: 0 };

export interface RefreshModelsOptions {
    /** Only this provider (the menu's active one); all ready providers otherwise. */
    providerId?: string;
    /** Merge newly discovered ids into a CLOUD provider's curated roster too.
     *  The quiet background sweep leaves curated cloud rosters alone; a click
     *  on Refresh is the trader asking for the provider's latest models. */
    mergeCloudModels?: boolean;
}

export interface UseModelCatalogRefreshResult {
    /** The user-triggered refresh: every ready provider, cloud rosters merged. */
    refreshNow: () => Promise<ModelRefreshOutcome>;
    /** The explicit refresh with its options and an honest outcome. */
    refreshModels: (opts?: RefreshModelsOptions) => Promise<ModelRefreshOutcome>;
    /** True while a model discovery sweep is currently in progress. */
    isSweeping: boolean;
}

type ProviderUpdates = Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>;

/**
 * What one provider's discovered catalog changes, decided without React so it
 * is testable offline. Local servers always merge (their list IS what is
 * loaded); a cloud provider with a curated roster keeps it untouched unless
 * `mergeCloudModels` — and even then discovered ids are APPENDED
 * (`appendDiscoveredModels`), so manual picks and their order survive and
 * nothing is ever deleted. `updates` is null
 * when nothing changed.
 */
export const planProviderRefresh = (
    provider: Pick<ProviderConfig, 'baseUrl' | 'models' | 'selectedModel' | 'modelContextWindows'>,
    catalog: { ids: string[]; windows?: Record<string, number> },
    opts: { mergeCloudModels?: boolean } = {},
): { updates: ProviderUpdates | null; freshCount: number } => {
    const discovered = catalog.ids;
    const isLocal = isLocalBaseUrl(provider.baseUrl);
    const hasCuratedRoster = provider.models.length > 0;
    const nextModels = isLocal
        ? mergeDiscoveredModels(provider.models, discovered)
        : hasCuratedRoster
            ? (opts.mergeCloudModels ? appendDiscoveredModels(provider.models, discovered) : provider.models)
            : sortModelsFreeFirst(discovered);
    const isUnchanged = provider.models.length === nextModels.length
        && provider.models.every((m, idx) => m === nextModels[idx]);
    const existing = new Set(provider.models);
    const freshCount = discovered.filter(m => !existing.has(m)).length;
    const nextWindows = mergeModelContextWindows(provider.modelContextWindows, catalog.windows ?? {});
    const windowsChanged = !sameModelContextWindows(provider.modelContextWindows, nextWindows);
    if (!((!isUnchanged && nextModels.length > 0) || windowsChanged)) return { updates: null, freshCount };
    const updates: ProviderUpdates = isUnchanged ? {} : { models: nextModels };
    if (!isUnchanged && provider.selectedModel && !nextModels.includes(provider.selectedModel)) {
        updates.selectedModel = nextModels[0] || '';
    }
    if (windowsChanged) updates.modelContextWindows = nextWindows;
    return { updates, freshCount };
};

/** Whether a refresh already running with `running` options answers a new
 *  request for `wanted`: same or wider scope, and it merges cloud rosters if
 *  the request asks for that. Otherwise the request queues behind it. */
export const refreshCovers = (running: RefreshModelsOptions, wanted: RefreshModelsOptions): boolean =>
    (!running.providerId || wanted.providerId === running.providerId)
    && (!wanted.mergeCloudModels || Boolean(running.mergeCloudModels));

export const useModelCatalogRefresh = (
    providerConfigs: ProviderConfig[],
    onUpdateProvider: (id: string, updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>) => Promise<void>,
): UseModelCatalogRefreshResult => {
    const configsRef = useRef(providerConfigs);
    configsRef.current = providerConfigs;
    const updateRef = useRef(onUpdateProvider);
    updateRef.current = onUpdateProvider;
    // The in-flight refresh: a second request joins it instead of starting a
    // parallel one, and still gets the real outcome — UNLESS it asks for more
    // than the running one does. A click on Refresh during the quiet boot
    // sweep must not inherit "keep curated cloud rosters", or the click would
    // report on a refresh that never looked for new cloud models.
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
            try {
                const targets = configsRef.current.filter(
                    p => p.isEnabled && (p.baseUrl || '').trim().length > 0 && ((p.apiKey || '').trim().length > 0 || isLocalBaseUrl(p.baseUrl))
                        && (!opts.providerId || p.id === opts.providerId),
                );
                const results = await Promise.allSettled(
                    targets.map(async provider => {
                        const catalog = await discoverProviderModelCatalog({
                            baseUrl: provider.baseUrl,
                            apiKey: provider.apiKey,
                            apiFormat: provider.apiFormat,
                        });
                        const plan = planProviderRefresh(provider, catalog, { mergeCloudModels: opts.mergeCloudModels });
                        if (plan.updates) await updateRef.current(provider.id, plan.updates);
                        return plan.freshCount;
                    }),
                );
                results.forEach((r, i) => {
                    if (r.status === 'fulfilled') {
                        successes += 1;
                        freshCount += r.value;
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
                window.dispatchEvent(new CustomEvent('august:model-refresh-end', { detail: { successes, failed, freshCount } }));
            }
            return { successes, failed, freshCount };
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
    const refreshNow = useCallback(() => refreshModels({ mergeCloudModels: true }), [refreshModels]);

    useEffect(() => {
        let cancelled = false;

        // Requirement: execute automatically every time the user opens the app
        // Small boot delay (3s) so the first paint never competes with the sweep.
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
