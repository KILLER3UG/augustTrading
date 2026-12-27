/**
 * LocalCliProviderCard — Settings → AI Setup card for allowlisted Local CLI
 * Subscription Bridges (`Claude CLI`, `Codex CLI`, `Gemini CLI`).
 *
 * Runs read-only binary + auth config detection via Rust (`cli_provider_detect`),
 * discloses exact capabilities (`Streaming: Yes · Tools: Text-only · Vision: No`),
 * lets the trader enter any runtime model ID (zero hardcoded models), and adds
 * or updates the provider in Preferences.
 */
import React, { useCallback, useState } from 'react';
import type { ProviderConfig } from '../../types/provider';
import type { ProviderManagerProps } from './ProviderManager';
import {
    buildLocalCliProviderConfig,
    detectLocalCliBackends,
    isValidLocalCliModelId,
    LOCAL_CLI_PRESETS,
    type LocalCliBackendStatus,
} from '../../services/providers/localCliProvider';
import { testConnection } from '../../services/providers/GenericProviderService';

const BUTTON = 'min-h-[28px] rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const QUIET = `${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`;

interface Props {
    configs: ProviderConfig[];
    onAddCustomProvider: ProviderManagerProps['onAddCustomProvider'];
    onUpdateProvider: ProviderManagerProps['onUpdateProvider'];
}

export const LocalCliProviderCard: React.FC<Props> = ({
    configs,
    onAddCustomProvider,
    onUpdateProvider,
}) => {
    const [scanning, setScanning] = useState(false);
    const [desktopAvailable, setDesktopAvailable] = useState<boolean | null>(null);
    const [statuses, setStatuses] = useState<LocalCliBackendStatus[]>([]);
    const [models, setModels] = useState<Record<string, string>>({
        claude: 'default',
        codex: 'default',
        gemini: 'default',
    });
    const [busyId, setBusyId] = useState<string | null>(null);
    const [note, setNote] = useState<string>('');

    const scan = useCallback(async () => {
        setScanning(true);
        setNote('');
        try {
            const res = await detectLocalCliBackends();
            setDesktopAvailable(res.desktopAvailable);
            setStatuses(res.backends);
            if (!res.desktopAvailable) {
                setNote('Local CLI subscription bridges require the August desktop app.');
            }
        } catch (err) {
            setNote(err instanceof Error ? err.message : 'Could not scan local CLIs.');
        } finally {
            setScanning(false);
        }
    }, []);

    const handleAddOrUpdate = useCallback(async (presetId: 'claude' | 'codex' | 'gemini') => {
        const preset = LOCAL_CLI_PRESETS.find(p => p.id === presetId);
        if (!preset) return;
        const typedModel = (models[presetId] ?? '').trim() || 'default';
        if (!isValidLocalCliModelId(typedModel)) {
            setNote(`${preset.label}: model ID contains invalid characters.`);
            return;
        }
        setBusyId(presetId);
        setNote('');
        try {
            const existing = configs.find(c => c.apiFormat === 'local_cli' && c.baseUrl === preset.baseUrl);
            if (existing) {
                const nextModels = existing.models.includes(typedModel)
                    ? existing.models
                    : [typedModel, ...existing.models];
                await onUpdateProvider(existing.id, {
                    models: nextModels,
                    selectedModel: typedModel,
                    isEnabled: true,
                    modelOverrides: {
                        ...(existing.modelOverrides ?? {}),
                        [typedModel]: {
                            ...(existing.modelOverrides?.[typedModel] ?? {}),
                            supportsTools: false,
                            inputTypes: { text: true, image: false },
                        },
                    },
                });
                setNote(`Updated ${preset.label} with model "${typedModel}".`);
            } else {
                const cfg = buildLocalCliProviderConfig(preset, typedModel);
                await onAddCustomProvider(cfg);
                setNote(`Added ${preset.label} (${typedModel}).`);
            }
        } catch (err) {
            setNote(err instanceof Error ? err.message : `Could not save ${preset.label}.`);
        } finally {
            setBusyId(null);
        }
    }, [configs, models, onAddCustomProvider, onUpdateProvider]);

    const handleTest = useCallback(async (presetId: 'claude' | 'codex' | 'gemini') => {
        const preset = LOCAL_CLI_PRESETS.find(p => p.id === presetId);
        if (!preset) return;
        const typedModel = (models[presetId] ?? '').trim() || 'default';
        setBusyId(`test-${presetId}`);
        setNote(`Testing ${preset.label}…`);
        try {
            const cfg = buildLocalCliProviderConfig(preset, typedModel);
            const res = await testConnection({
                ...cfg,
                id: `test-cli-${presetId}`,
                isBuiltIn: false,
            });
            setNote(res.success ? `${preset.label}: ${res.message || 'connected'}` : `${preset.label}: ${res.message || 'test failed'}`);
        } catch (err) {
            setNote(err instanceof Error ? err.message : `${preset.label} test failed.`);
        } finally {
            setBusyId(null);
        }
    }, [models]);

    return (
        <section data-testid="local-cli-providers-card" className="mt-4 rounded-card border border-hairline bg-surface-page/50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h4 className="text-ui-sm font-semibold text-zinc-100">Local CLI subscriptions</h4>
                    <p className="mt-0.5 text-ui-xs text-zinc-400">
                        Use your signed-in Claude, Codex, or Gemini CLI locally without separate API keys. Streaming: Yes · Tools: Text-only · Vision: No.
                    </p>
                </div>
                <button type="button" className={QUIET} onClick={() => void scan()} disabled={scanning} data-testid="local-cli-scan">
                    {scanning ? 'Scanning…' : 'Detect CLIs'}
                </button>
            </div>

            <div className="mt-3 space-y-2">
                {LOCAL_CLI_PRESETS.map(preset => {
                    const st = statuses.find(s => s.id === preset.id);
                    const existing = configs.find(c => c.apiFormat === 'local_cli' && c.baseUrl === preset.baseUrl);
                    return (
                        <div key={preset.id} className="rounded-control border border-hairline bg-surface-panel/60 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-ui-xs font-semibold text-zinc-100">{preset.label}</span>
                                    <span className="font-figure text-ui-2xs text-zinc-500">{preset.baseUrl}</span>
                                    {st && (
                                        <span className="rounded-badge border border-hairline px-1.5 py-0.5 text-ui-2xs text-zinc-300">
                                            {st.installed ? (st.authDetected ? 'Installed · config found' : 'Installed · sign in via CLI') : 'Not on PATH'}
                                        </span>
                                    )}
                                    {existing && (
                                        <span className="rounded-badge bg-zinc-800 px-1.5 py-0.5 text-ui-2xs text-zinc-300">
                                            Added ({existing.selectedModel})
                                        </span>
                                    )}
                                </div>
                                <div className="flex items-center gap-1.5">
                                    <button
                                        type="button"
                                        className={QUIET}
                                        disabled={busyId !== null}
                                        onClick={() => void handleTest(preset.id)}
                                        data-testid={`local-cli-test-${preset.id}`}
                                    >
                                        {busyId === `test-${preset.id}` ? 'Testing…' : 'Test'}
                                    </button>
                                    <button
                                        type="button"
                                        className={QUIET}
                                        disabled={busyId !== null}
                                        onClick={() => void handleAddOrUpdate(preset.id)}
                                        data-testid={`local-cli-add-${preset.id}`}
                                    >
                                        {existing ? 'Update' : 'Add'}
                                    </button>
                                </div>
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                                <label className="text-ui-2xs text-zinc-400" htmlFor={`cli-model-${preset.id}`}>Runtime model</label>
                                <input
                                    id={`cli-model-${preset.id}`}
                                    value={models[preset.id] ?? 'default'}
                                    onChange={e => setModels(prev => ({ ...prev, [preset.id]: e.target.value }))}
                                    placeholder={preset.modelPlaceholder}
                                    className="min-w-[180px] flex-1 rounded-control border border-hairline bg-surface-page px-2 py-1 font-figure text-ui-xs text-zinc-100 placeholder:text-zinc-600"
                                />
                            </div>
                            {st && <p className="mt-1 text-ui-2xs text-zinc-500">{st.authHint}</p>}
                        </div>
                    );
                })}
            </div>

            {desktopAvailable === false && (
                <p className="mt-2 text-ui-xs text-zinc-500">Open the August desktop app to run local CLI subprocesses.</p>
            )}
            {note && <p className="mt-2 text-ui-xs text-zinc-400" role="status" data-testid="local-cli-note">{note}</p>}
        </section>
    );
};

export default LocalCliProviderCard;
