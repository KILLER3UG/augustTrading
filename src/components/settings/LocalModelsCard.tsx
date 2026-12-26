/**
 * Local models (O-161) — find LM Studio / Ollama running on this machine, add
 * either as a provider in one click, keep its model list current, and pull a
 * new model into Ollama with live progress. August stays the client: the local
 * server owns the weights and the GPU (services/providers/localModelServers).
 */
import React, { useCallback, useState } from 'react';
import type { ProviderConfig } from '../../types/provider';
import type { ProviderManagerProps } from './ProviderManager';
import {
    cancelPull, canPullModels, describePullProgress, detectLocalServer, detectLocalServers,
    isPullableModelName, localServerPresets, normaliseLocalAddress, providerForServer, pullModel,
    serverAddressFor, supportsPull,
    type LocalServerState,
} from '../../services/providers/localModelServers';
import { LocalCliProviderCard } from './LocalCliProviderCard';

const BUTTON = 'min-h-[28px] rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const QUIET = `${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`;

const START_HINT: Record<string, string> = {
    lmstudio: 'Not running here. In LM Studio open Developer and start the server; if it uses another port, change the address and look again.',
    ollama: 'Not running here. Start Ollama (default port 11434), or install it from ollama.com.',
};

interface Props {
    configs: ProviderConfig[];
    onAddCustomProvider: ProviderManagerProps['onAddCustomProvider'];
    onUpdateProvider: ProviderManagerProps['onUpdateProvider'];
}

export const LocalModelsCard: React.FC<Props> = ({ configs, onAddCustomProvider, onUpdateProvider }) => {
    const [servers, setServers] = useState<LocalServerState[] | null>(null);
    const [scanning, setScanning] = useState(false);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [note, setNote] = useState<string>('');
    const [pullName, setPullName] = useState('');
    const [pulling, setPulling] = useState<{ requestId: string | null; line: string } | null>(null);
    // Per-server address: a provider already added for it wins, else the preset.
    const [addresses, setAddresses] = useState<Record<string, string>>(
        () => Object.fromEntries(localServerPresets().map(p => [p.id, serverAddressFor(p, configs)])),
    );

    const scan = useCallback(async () => {
        const resolved: Record<string, string> = {};
        for (const p of localServerPresets()) {
            const typed = addresses[p.id] ?? p.baseUrl;
            const url = normaliseLocalAddress(typed);
            if (!url) {
                setNote(`${p.name}: "${typed}" is not a local address (e.g. 127.0.0.1:1234).`);
                return;
            }
            resolved[p.id] = url;
        }
        setAddresses(resolved);
        setScanning(true);
        setNote('');
        try {
            setServers(await detectLocalServers(resolved));
        } finally {
            setScanning(false);
        }
    }, [addresses]);

    /** Add the server as a provider, or refresh an existing one's model list. */
    const sync = useCallback(async (s: LocalServerState) => {
        if (s.models.length === 0) {
            setNote(`${s.preset.name} lists no chat models yet. Download one first.`);
            return;
        }
        setBusyId(s.preset.id);
        try {
            const existing = providerForServer(configs, s.baseUrl);
            if (existing) {
                const added = s.models.filter(m => !existing.models.includes(m)).length;
                await onUpdateProvider(existing.id, {
                    models: s.models,
                    selectedModel: s.models.includes(existing.selectedModel) ? existing.selectedModel : s.models[0],
                    isEnabled: true,
                });
                setNote(`${existing.name}: ${s.models.length} model(s), ${added} new.`);
            } else {
                await onAddCustomProvider({
                    id: s.preset.id,
                    name: s.preset.name,
                    baseUrl: s.baseUrl,
                    apiKey: '',
                    apiFormat: s.preset.apiFormat,
                    models: s.models,
                    selectedModel: s.models[0],
                    providerPreset: s.preset.id,
                });
                setNote(`${s.preset.name} added with ${s.models.length} model(s). Pick one in any model menu.`);
            }
        } catch (e) {
            setNote(e instanceof Error ? e.message : 'Could not save the provider.');
        } finally {
            setBusyId(null);
        }
    }, [configs, onAddCustomProvider, onUpdateProvider]);

    const pull = useCallback(async (s: LocalServerState) => {
        const name = pullName.trim();
        if (!isPullableModelName(name)) {
            setNote('Type an Ollama model name, e.g. qwen2.5:7b.');
            return;
        }
        setNote('');
        setPulling({ requestId: null, line: 'starting' });
        const result = await pullModel(s.baseUrl, name, (p, requestId) => {
            setPulling({ requestId, line: describePullProgress(p) });
        });
        setPulling(null);
        if (!result.ok) {
            setNote(result.cancelled ? 'Pull cancelled.' : `Pull failed: ${result.message ?? 'unknown error'}`);
            return;
        }
        setPullName('');
        // Re-read the server so the new model is listed, and keep an existing
        // provider's list in step with it.
        const fresh = await detectLocalServer(s.preset, s.baseUrl);
        setServers(prev => prev?.map(x => (x.preset.id === fresh.preset.id ? fresh : x)) ?? [fresh]);
        if (providerForServer(configs, s.baseUrl)) await sync(fresh);
        else setNote(`${name} is ready in Ollama. Add Ollama to August to use it.`);
    }, [pullName, configs, sync]);

    return (
        <section className="rounded-bubble border border-hairline bg-surface-panel p-4" data-testid="local-models-card" data-settings-row>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-ui-dense font-semibold text-zinc-200">Local models</h3>
                    <p className="mt-1 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        Run models on this computer with LM Studio or Ollama and use them like any other
                        provider: no key, nothing leaves the machine. The desk calls tools, so pick a model
                        with tool calling, and set its prompt profile to Compact local if it is small.
                    </p>
                </div>
                <button type="button" className={`${QUIET} shrink-0`} onClick={() => { void scan(); }} disabled={scanning} data-testid="local-models-scan">
                    {scanning ? 'Looking…' : servers ? 'Look again' : 'Find local servers'}
                </button>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {localServerPresets().map(p => (
                    <label key={p.id} className="block text-ui-xs text-zinc-500">
                        {p.name.replace(/ \(Local\)$/, '')} address
                        <input
                            value={addresses[p.id] ?? p.baseUrl}
                            onChange={e => setAddresses(a => ({ ...a, [p.id]: e.target.value }))}
                            onKeyDown={e => { if (e.key === 'Enter') void scan(); }}
                            spellCheck={false}
                            className="mt-1 w-full rounded-control border border-hairline bg-surface-page px-2 py-1.5 font-figure text-ui-xs text-zinc-100"
                            data-testid={`local-server-address-${p.id}`}
                        />
                    </label>
                ))}
            </div>

            {servers && (
                <div className="mt-3 space-y-2">
                    {servers.map(s => {
                        const existing = providerForServer(configs, s.baseUrl);
                        return (
                            <div key={s.preset.id} className="rounded-control border border-hairline bg-surface-panel/50 px-3 py-2" data-testid={`local-server-${s.preset.id}`}>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="min-w-0">
                                        <p className="text-ui-xs font-semibold text-zinc-200">
                                            {s.preset.name}
                                            <span className="ml-2 font-mono font-normal text-zinc-500">{s.baseUrl}</span>
                                        </p>
                                        <p className="text-ui-xs leading-4 text-zinc-500" role="status">
                                            {s.running
                                                ? `Running · ${s.models.length} chat model(s)${existing ? ` · added as “${existing.name}”` : ''}`
                                                : START_HINT[s.preset.id] ?? 'Not running.'}
                                        </p>
                                    </div>
                                    {s.running && (
                                        <button type="button" className={QUIET} disabled={busyId === s.preset.id} onClick={() => { void sync(s); }} data-testid={`local-server-sync-${s.preset.id}`}>
                                            {existing ? 'Update model list' : 'Add to August'}
                                        </button>
                                    )}
                                </div>
                                {s.running && s.models.length > 0 && (
                                    <p className="mt-1 truncate font-figure text-ui-xs text-zinc-400" title={s.models.join(', ')}>
                                        {s.models.join(' · ')}
                                    </p>
                                )}
                                {s.running && supportsPull(s.preset) && (
                                    canPullModels() ? (
                                        <div className="mt-2 flex flex-wrap items-center gap-2">
                                            <input
                                                value={pullName}
                                                onChange={e => setPullName(e.target.value)}
                                                placeholder="Model to pull, e.g. qwen2.5:7b"
                                                aria-label="Ollama model to pull"
                                                disabled={Boolean(pulling)}
                                                className="min-w-0 flex-1 rounded-control border border-hairline bg-surface-page px-2 py-1.5 font-figure text-ui-xs text-zinc-100 placeholder:text-zinc-600"
                                                data-testid="local-models-pull-name"
                                            />
                                            {pulling ? (
                                                <button type="button" className={QUIET} onClick={() => { if (pulling.requestId) void cancelPull(pulling.requestId); }} disabled={!pulling.requestId} data-testid="local-models-pull-cancel">
                                                    Cancel
                                                </button>
                                            ) : (
                                                <button type="button" className={QUIET} onClick={() => { void pull(s); }} disabled={!pullName.trim()} data-testid="local-models-pull">
                                                    Pull
                                                </button>
                                            )}
                                        </div>
                                    ) : (
                                        <p className="mt-1 text-ui-xs text-zinc-500">Pulling a model needs the desktop app; run <code className="font-mono">ollama pull &lt;name&gt;</code> meanwhile.</p>
                                    )
                                )}
                                {s.running && s.preset.id === 'lmstudio' && (
                                    <p className="mt-1 text-ui-xs leading-4 text-zinc-500">Download models in LM Studio’s Discover tab, then Update model list.</p>
                                )}
                                {pulling && supportsPull(s.preset) && (
                                    <p className="mt-1 font-figure text-ui-xs text-zinc-300" role="status" data-testid="local-models-pull-progress">{pulling.line}</p>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
            {note && <p className="mt-2 text-ui-xs leading-4 text-zinc-400" role="status" data-testid="local-models-note">{note}</p>}
            <LocalCliProviderCard configs={configs} onAddCustomProvider={onAddCustomProvider} onUpdateProvider={onUpdateProvider} />
        </section>
    );
};

export default LocalModelsCard;
