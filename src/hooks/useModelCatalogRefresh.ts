/**
 * useModelCatalogRefresh — keeps every provider's model list fresh so all
 * model dropdowns (composer selector, bot dialog, team seats)
 * show the provider's CURRENT catalog without anyone visiting Settings.
 *
 * Design: a quiet background sweep keyed on a persisted last-checked
 * timestamp. On app boot (and every 6h while the app stays open) each
 * ready provider's /models endpoint is queried; discovered ids are merged
 * (never removed: nobody asked) straight into the provider config through
 * the same onUpdateProvider path Settings uses. A CLICK on Refresh makes the
 * list match the provider: models it no longer lists leave, except the ones
 * the trader set up by hand. Either way React state, Preferences, and
 * every dropdown re-derive from one source of truth. Failures are silent
 * (offline / no /models endpoint) — the existing list stays authoritative
 * until a sweep succeeds.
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

interface RefreshModelsOptions {
    /** Only this provider (the menu's active one); all ready providers otherwise. */
    providerId?: string;
    /** Make every saved list match what its provider lists now: new models in,
     *  gone ones out. The quiet background sweep leaves curated cloud rosters
     *  alone and removes nothing; a click on Refresh is the trader asking. */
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

/** Settings writes `inputTypes` for a model the trader typed in (or whose input
 *  types they chose), and only a provider's own answer ever sets `isFree`. A
 *  preset's shipped defaults have the same shape, and nobody set those up. */
const isSetUpByHand = (provider: RefreshedProvider, id: string): boolean => {
    const saved = provider.modelOverrides?.[id];
    return saved?.inputTypes !== undefined && saved.isFree === undefined
        && !findProviderPreset(provider.providerPreset)?.defaultModels.some(m => m.id === id);
};

/**
 * What one provider's discovered catalog changes, decided without React so it
 * is testable offline. The quiet sweep only adds, and only to a local server's
 * list (that list IS what is installed) or an empty one. `matchProvider` also
 * appends to a curated cloud roster and drops what the provider no longer
 * lists; the rest keeps its order. An answer that is empty or only part of the
 * list proves nothing about a missing id, so it removes nothing.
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

/** Whether a refresh already running with `running` options answers a new
 *  request for `wanted`: same or wider scope, and it matches lists to their
 *  providers if the request asks for that. Otherwise the request queues behind it. */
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
                        // The answer took a moment. Plan on the provider as it is
                        // NOW, so a model added meanwhile is not lost, and drop
                        // the answer if it was deleted or points elsewhere.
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
