/**
 * localModelServers — find the trader's local model servers and manage their
 * models from inside August (O-161).
 *
 * AUGUST IS THE CLIENT. LM Studio and Ollama own the weights, the GPU and the
 * downloads; August finds a running server, adds it as a keyless provider in
 * one click, and (for Ollama, which has a pull API) pulls a new model by name
 * with live progress. LM Studio downloads stay in LM Studio's own Discover
 * tab; they show up here on the next refresh.
 *
 * The servers it looks for are the keyless local presets in
 * `modelCatalogCore` › `PROVIDER_PRESETS` — one list, so adding a preset
 * there makes it detectable here. Detection reuses the shipped discovery path
 * (`discoverProviderModelCatalog`: Electron main on desktop, the dev proxy in
 * the browser), so it obeys the same wire policy as every other provider call.
 */
import { isLocalBaseUrl } from '../../../shared/providerRequestPolicy.cjs';
import { discoverProviderModelCatalog } from '../infrastructure/ProviderConfigService';
import { PROVIDER_PRESETS, type ProviderPresetDef } from './modelCatalogCore';
import type { ProviderConfig } from '../../types/provider';

/** The keyless presets on a local address: what "find local servers" probes. */
export const localServerPresets = (): ProviderPresetDef[] =>
    PROVIDER_PRESETS.filter(p => !p.requiresKey && isLocalBaseUrl(p.baseUrl));

/** Embedding models cannot chat; a server lists them beside the chat models. */
export const isChatModelId = (id: string): boolean => !/(^|[-_/.:])(text-)?embed(ding)?s?([-_/.:]|$)|nomic-embed|bge-|e5-|all-minilm/i.test(id);

/** Ollama's model-name charset (also enforced in Electron main). */
export const isPullableModelName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(name.trim());

const sameServer = (a: string, b: string): boolean => {
    const norm = (u: string) => {
        try {
            const x = new URL(u.trim());
            const host = x.hostname === 'localhost' ? '127.0.0.1' : x.hostname;
            return `${host}:${x.port}`;
        } catch {
            return u.trim().toLowerCase();
        }
    };
    return norm(a) === norm(b);
};

/** The provider already pointing at this server, if the trader has one. */
export const providerForServer = (configs: readonly ProviderConfig[], baseUrl: string): ProviderConfig | undefined =>
    configs.find(c => sameServer(c.baseUrl, baseUrl));

/** A typed address → the base URL the server answers on, or null when it is
 *  not a local one. "localhost:1235" and "127.0.0.1:1235/v1" both read as
 *  http://…:1235/v1; anything off this machine or the LAN is refused. */
export const normaliseLocalAddress = (raw: string): string | null => {
    let t = raw.trim();
    if (!t) return null;
    if (!/^https?:\/\//i.test(t)) t = `http://${t}`;
    try {
        const u = new URL(t);
        const path = u.pathname.replace(/\/+$/, '');
        const base = `${u.protocol}//${u.host}${path && path !== '/' ? path : '/v1'}`;
        return isLocalBaseUrl(base) ? base : null;
    } catch {
        return null;
    }
};

/** Where to look for a preset's server: the address of a provider the trader
 *  already added for it (they may run LM Studio on another port), else the
 *  preset's default. */
export const serverAddressFor = (preset: ProviderPresetDef, configs: readonly ProviderConfig[]): string =>
    configs.find(c => c.providerPreset === preset.id)?.baseUrl ?? preset.baseUrl;

export interface LocalServerState {
    preset: ProviderPresetDef;
    /** The address probed (the preset default or the trader's). */
    baseUrl: string;
    running: boolean;
    /** Chat-capable model ids the server lists (downloaded, loaded or not). */
    models: string[];
    /** Why it is not reachable, in the server's or the network's words. */
    error?: string;
}

export const detectLocalServer = async (preset: ProviderPresetDef, baseUrl: string = preset.baseUrl): Promise<LocalServerState> => {
    try {
        const catalog = await discoverProviderModelCatalog({ baseUrl, apiKey: '', apiFormat: preset.apiFormat });
        return { preset, baseUrl, running: true, models: catalog.ids.filter(isChatModelId) };
    } catch (e) {
        return { preset, baseUrl, running: false, models: [], error: e instanceof Error ? e.message : String(e) };
    }
};

export const detectLocalServers = (addresses: Readonly<Record<string, string>> = {}): Promise<LocalServerState[]> =>
    Promise.all(localServerPresets().map(p => detectLocalServer(p, addresses[p.id] ?? p.baseUrl)));

// ── pull (Ollama) ────────────────────────────────────────────────────────

export interface PullProgress {
    status: string;
    total?: number;
    completed?: number;
}

interface LocalModelsIpc {
    pull: (req: { baseUrl: string; model: string; requestId: string }) => Promise<{ ok: boolean; cancelled?: boolean; message?: string }>;
    cancel: (requestId: string) => Promise<boolean>;
    onProgress: (cb: (p: PullProgress & { requestId: string }) => void) => () => void;
}

const ipc = (): LocalModelsIpc | undefined =>
    (globalThis as { electronAPI?: { localModels?: LocalModelsIpc } }).electronAPI?.localModels;

/** Pulling needs Electron main: the page's CSP allows no plain-http fetch. */
export const canPullModels = (): boolean => Boolean(ipc());

/** Only Ollama exposes a pull API; LM Studio downloads in its own app. */
export const supportsPull = (preset: ProviderPresetDef): boolean => preset.id === 'ollama';

/** "downloading 42% (1.9 / 4.7 GB)" — what the card prints for a progress event. */
export const describePullProgress = (p: PullProgress): string => {
    const gb = (n: number) => (n / 1e9).toFixed(1);
    if (typeof p.total === 'number' && p.total > 0 && typeof p.completed === 'number') {
        const pct = Math.min(100, Math.floor((p.completed / p.total) * 100));
        const verb = p.status.startsWith('pulling') || p.status.startsWith('downloading') ? 'downloading' : p.status;
        return `${verb} ${pct}% (${gb(p.completed)} / ${gb(p.total)} GB)`;
    }
    return p.status || 'starting';
};

export const pullModel = async (
    baseUrl: string,
    model: string,
    /** Each progress event, with the pull's id (what `cancelPull` takes). */
    onProgress: (p: PullProgress, requestId: string) => void,
): Promise<{ ok: boolean; cancelled?: boolean; message?: string; requestId: string }> => {
    const api = ipc();
    const requestId = `pull-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    if (!api) return { ok: false, message: 'Pulling a model needs the desktop app.', requestId };
    if (!isPullableModelName(model)) return { ok: false, message: 'That is not a model name Ollama accepts (e.g. qwen2.5:7b).', requestId };
    const off = api.onProgress(p => { if (p.requestId === requestId) onProgress(p, requestId); });
    try {
        return { ...(await api.pull({ baseUrl, model: model.trim(), requestId })), requestId };
    } finally {
        off();
    }
};

export const cancelPull = (requestId: string): Promise<boolean> =>
    ipc()?.cancel(requestId) ?? Promise.resolve(false);
