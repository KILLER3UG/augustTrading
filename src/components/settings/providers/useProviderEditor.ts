import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { probeAndLearn } from '../../../services/learning/harnessLessonProbe';
import { discoverProviderModelCatalog } from '../../../services/infrastructure/ProviderConfigService';
import { testConnection } from '../../../services/providers/GenericProviderService';
import { type ProviderPresetDef } from '../../../services/providers/catalog/presets';
import { normalizeFetchedCatalog } from '../../../services/providers/catalog/readCatalog';
import type { ModelCatalogEntry, ProviderConfig } from '../../../types/provider';
import { mergeModelContextWindows } from '../../../utils/providerUtils';
import { validateProviderUrl } from '../../../utils/providerUrlValidation';
import type { useConfirmDialog } from '../../shared/ConfirmDialog';
import { useToastActions } from '../../shared/Toast';
import type { BenchmarkProgress } from './ModelReadiness';
import {
    addEntry, applyPreset, changedProviderFields, chooseModels, draftFromConfig, draftName, moveEntry, newDraft,
    newProviderFields, removeEntry, restorePresetModels, rowAfterMove, switchAddTab, testConfigOf, updateEntry,
    type AddTab, type ProviderDraft,
} from './providerDraft';
import type { ProviderManagerProps } from './providerManagerProps';

const BENCHMARK_CHECKS = 6;

const messageOf = (err: unknown, fallback: string): string => (err instanceof Error ? err.message : fallback);

type EditorOptions = Pick<ProviderManagerProps, 'onUpdateProvider' | 'onAddCustomProvider' | 'onDirtyChange'>
    & { confirm: ReturnType<typeof useConfirmDialog>['confirm'] };

/** The provider being added or changed: its draft, the tests, the model search, and saving. */
export const useProviderEditor = ({ onUpdateProvider, onAddCustomProvider, onDirtyChange, confirm }: EditorOptions) => {
    const toast = useToastActions();
    /** Null while the list is on screen. */
    const [draft, setDraft] = useState<ProviderDraft | null>(null);
    /** The draft when it was opened, to see if something changed. */
    const [openedJson, setOpenedJson] = useState('');
    const [expandedIdx, setExpandedIdx] = useState<number | null>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
    const [benchmark, setBenchmark] = useState<BenchmarkProgress | null>(null);
    const benchmarkAbortRef = useRef<AbortController | null>(null);
    const [fetching, setFetching] = useState(false);
    /** The models that the provider offers, while the trader picks from them. */
    const [offeredModels, setOfferedModels] = useState<ModelCatalogEntry[] | null>(null);

    const isDirty = useMemo(() => draft !== null && JSON.stringify(draft) !== openedJson, [draft, openedJson]);
    const url = useMemo(() => validateProviderUrl(draft?.baseUrl ?? ''), [draft?.baseUrl]);

    useEffect(() => {
        onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);

    useEffect(() => () => benchmarkAbortRef.current?.abort(), []);

    // Leaving must clear the mark for unsaved changes, or Settings would keep asking.
    useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

    const edit = useCallback((change: (prev: ProviderDraft) => ProviderDraft): void => {
        setDraft(prev => prev && change(prev));
    }, []);

    const open = (next: ProviderDraft): void => {
        setDraft(next);
        setOpenedJson(JSON.stringify(next));
        setExpandedIdx(null);
        setError('');
        setTestResult(null);
    };

    const leave = (): void => {
        setDraft(null);
        setOpenedJson('');
        setOfferedModels(null);
    };

    const close = async (): Promise<void> => {
        if (isDirty) {
            const ok = await confirm({
                title: 'Discard unsaved changes?',
                message: 'Your edits to this model provider have not been saved.',
                confirmLabel: 'Discard',
                destructive: true,
            });
            if (!ok) return;
        }
        leave();
        setError('');
        setTestResult(null);
    };

    /** A preset or another tab replaces the models, so no row stays open. */
    const replaceModels = (change: (prev: ProviderDraft) => ProviderDraft): void => {
        edit(change);
        setExpandedIdx(null);
        setError('');
    };

    const updateModel = (idx: number, patch: Partial<ModelCatalogEntry>): void => edit(prev => updateEntry(prev, idx, patch));

    const removeModel = (idx: number): void => {
        edit(prev => removeEntry(prev, idx));
        setExpandedIdx(open => (open === null || open === idx ? null : open > idx ? open - 1 : open));
    };

    const moveModel = (from: number, to: number): void => {
        edit(prev => moveEntry(prev, from, to));
        setExpandedIdx(open => (open === null ? null : rowAfterMove(open, from, to)));
    };

    const restored = draft && restorePresetModels(draft);
    const restoreDefaults = restored ? (): void => {
        setDraft(restored.draft);
        setExpandedIdx(null);
        toast.success('Defaults restored', `Restored ${restored.preset.defaultModels.length} default models for ${restored.preset.name}.`);
    } : undefined;

    const fetchModels = async (): Promise<void> => {
        if (!draft) return;
        setError('');
        setFetching(true);
        try {
            const catalog = await discoverProviderModelCatalog({
                baseUrl: draft.baseUrl.trim(),
                apiKey: draft.apiKey.trim(),
                apiFormat: draft.apiFormat,
            });
            edit(prev => ({ ...prev, modelContextWindows: mergeModelContextWindows(prev.modelContextWindows, catalog.windows) }));
            setOfferedModels(catalog.entries?.length ? catalog.entries : normalizeFetchedCatalog(draft.apiFormat, catalog.ids));
        } catch (err) {
            const message = messageOf(err, 'Model discovery failed.');
            setError(message);
            toast.error('Fetch models failed', message);
        } finally {
            setFetching(false);
        }
    };

    const chooseOffered = (checkedIds: string[]): void => {
        if (!offeredModels) return;
        edit(prev => chooseModels(prev, offeredModels, checkedIds));
        setOfferedModels(null);
    };

    const test = async (): Promise<void> => {
        if (!draft) return;
        if (!url.valid) {
            setTestResult({ success: false, message: url.message || 'Fix the base URL first.' });
            return;
        }
        const model = draft.selectedModel || draft.entries[0]?.id;
        if (!model) {
            setTestResult({ success: false, message: 'Add or fetch at least one model before testing.' });
            return;
        }
        setTesting(true);
        setTestResult(null);
        try {
            const config = testConfigOf(draft, url.normalizedUrl, model);
            const result = await testConnection(config);
            setTestResult(result);
            // Learns the provider's habits. The test itself has already passed.
            if (result.success) await probeAndLearn(config).catch(() => undefined);
        } catch (err) {
            setTestResult({ success: false, message: messageOf(err, 'Connection test failed.') });
        } finally {
            setTesting(false);
        }
    };

    const runBenchmark = async (idx: number): Promise<void> => {
        const modelId = draft?.entries[idx]?.id;
        if (!draft || modelId === undefined) return;
        if (!url.valid) {
            setError(url.message || 'Enter a valid HTTP/HTTPS Base URL before benchmarking.');
            return;
        }
        benchmarkAbortRef.current?.abort();
        const ctrl = new AbortController();
        benchmarkAbortRef.current = ctrl;
        setBenchmark({ modelId, completed: 0, total: BENCHMARK_CHECKS });
        setError('');
        try {
            const { runModelReadinessBenchmark } = await import('../../../services/providers/modelReadinessBenchmark');
            const result = await runModelReadinessBenchmark(
                testConfigOf(draft, url.normalizedUrl, modelId),
                modelId,
                ({ completed, total }) => setBenchmark({ modelId, completed, total }),
                ctrl.signal,
            );
            if (!ctrl.signal.aborted) updateModel(idx, { readinessBenchmark: result });
        } catch (err) {
            if (!ctrl.signal.aborted) setError(messageOf(err, 'Model benchmark failed.'));
        } finally {
            if (benchmarkAbortRef.current === ctrl) {
                benchmarkAbortRef.current = null;
                setBenchmark(null);
            }
        }
    };

    const save = async (): Promise<void> => {
        if (!draft) return;
        const name = draftName(draft);
        if (!name) {
            setError('Enter a Provider ID (the Display name is optional).');
            return;
        }
        if (!url.valid) {
            setError(url.message || 'Enter a valid HTTP/HTTPS Base URL.');
            return;
        }
        setSaving(true);
        setError('');
        try {
            if (draft.mode === 'add') {
                const fields = newProviderFields(draft);
                await onAddCustomProvider(fields);
                toast.success('Provider added', `${name} saved with ${fields.models.length} model${fields.models.length === 1 ? '' : 's'}.`);
            } else if (draft.sourceId) {
                await onUpdateProvider(draft.sourceId, changedProviderFields(draft));
                toast.success('Provider saved', `${name} updated.`);
            }
            leave();
            onDirtyChange?.(false);
        } catch (err) {
            setError(messageOf(err, 'Could not save provider.'));
        } finally {
            setSaving(false);
        }
    };

    return {
        draft,
        urlError: url.valid ? null : url.message ?? '',
        expandedIdx, setExpandedIdx,
        saving, error, testing, testResult, benchmark, fetching, offeredModels,
        openNew: () => open(newDraft()),
        openExisting: (config: ProviderConfig) => open(draftFromConfig(config)),
        close,
        change: (patch: Partial<ProviderDraft>) => edit(prev => ({ ...prev, ...patch })),
        pickPreset: (preset: ProviderPresetDef) => replaceModels(prev => applyPreset(prev, preset)),
        pickTab: (tab: AddTab) => replaceModels(prev => switchAddTab(prev, tab)),
        addModel: (id: string) => edit(prev => addEntry(prev, id)),
        updateModel, removeModel, moveModel, restoreDefaults,
        fetchModels, chooseOffered, cancelOffered: () => setOfferedModels(null),
        test, runBenchmark, save,
    };
};

export type ProviderEditorState = ReturnType<typeof useProviderEditor>;
