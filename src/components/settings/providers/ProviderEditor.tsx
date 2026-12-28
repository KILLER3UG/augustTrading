import React from 'react';
import { DONE, toneClass } from '../../../utils/runStatus';
import { ArrowLeft, Check, RefreshIcon } from '../../shared/Icons';
import ChooseModelsModal from '../ChooseModelsModal';
import { ModelCatalog } from './ModelCatalog';
import { ProviderConnectionForm } from './ProviderConnectionForm';
import { ProviderCostFields } from './ProviderCostFields';
import { draftName, type ProviderDraft } from './providerDraft';
import { ProviderPresetPicker } from './ProviderPresetPicker';
import type { ProviderEditorState } from './useProviderEditor';

const NEGATIVE_BOX = `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')}`;
const DONE_BOX = `${DONE.border} ${DONE.surface} ${DONE.softText}`;

const EditorHeader: React.FC<{ draft: ProviderDraft; editor: ProviderEditorState }> = ({ draft, editor }) => (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-3">
        <div className="flex min-w-0 items-center gap-2">
            <button
                type="button"
                onClick={() => void editor.close()}
                data-testid="provider-editor-back"
                className="flex h-7 items-center gap-1.5 rounded-control border border-hairline bg-surface-panel px-2.5 text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
            >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Models
            </button>
            <span className="text-zinc-600" aria-hidden="true">/</span>
            <span className="truncate text-ui-sm font-semibold text-zinc-100">
                {draftName(draft) || (draft.mode === 'add' ? 'Add model provider' : '')}
            </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
            <button
                type="button"
                onClick={() => void editor.test()}
                disabled={editor.testing}
                data-testid="provider-editor-test-btn"
                className="flex h-8 items-center gap-1.5 rounded-control border border-hairline bg-surface-panel px-3 text-ui-dense font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-40"
            >
                <RefreshIcon className={`h-3.5 w-3.5 ${editor.testing ? 'animate-spin' : ''}`} aria-hidden="true" />
                {editor.testing ? 'Testing…' : 'Test'}
            </button>
            <button
                type="button"
                onClick={() => void editor.save()}
                disabled={editor.saving}
                data-testid="provider-editor-save-btn"
                className="flex h-8 items-center gap-1.5 rounded-control bg-zinc-100 px-3.5 text-ui-dense font-semibold text-zinc-950 transition-colors hover:bg-white disabled:opacity-40"
            >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                {editor.saving ? 'Saving…' : draft.mode === 'add' ? 'Add provider' : 'Save changes'}
            </button>
        </div>
    </div>
);

/** The page to add or change one provider. */
export const ProviderEditor: React.FC<{
    draft: ProviderDraft;
    editor: ProviderEditorState;
    children: React.ReactNode;
}> = ({ draft, editor, children }) => (
    <div data-testid="provider-editor-pane" className="space-y-5">
        <EditorHeader draft={draft} editor={editor} />

        {editor.error && (
            <div
                role="alert"
                data-testid="provider-editor-error"
                className={`rounded-control border ${NEGATIVE_BOX} px-3 py-2 text-ui-dense`}
            >
                {editor.error}
            </div>
        )}
        {editor.testResult && (
            <div
                role="status"
                data-testid="provider-editor-test-result"
                className={`rounded-control border px-3 py-2 text-ui-dense ${editor.testResult.success ? DONE_BOX : NEGATIVE_BOX}`}
            >
                {editor.testResult.message}
            </div>
        )}

        {draft.mode === 'add' && (
            <ProviderPresetPicker
                tab={draft.addTab}
                presetId={draft.presetId}
                onTab={editor.pickTab}
                onPreset={editor.pickPreset}
            />
        )}
        <ProviderConnectionForm draft={draft} urlError={editor.urlError} onChange={editor.change} />
        <ModelCatalog
            draft={draft}
            expandedIdx={editor.expandedIdx}
            setExpandedIdx={editor.setExpandedIdx}
            fetching={editor.fetching}
            onFetch={() => void editor.fetchModels()}
            onRestoreDefaults={editor.restoreDefaults}
            onAdd={editor.addModel}
            onUpdate={editor.updateModel}
            onMove={editor.moveModel}
            onRemove={editor.removeModel}
            onMakeDefault={id => editor.change({ selectedModel: id })}
            benchmark={editor.benchmark}
            onBenchmark={idx => void editor.runBenchmark(idx)}
        />
        <ProviderCostFields draft={draft} onChange={editor.change} />

        {editor.offeredModels && (
            <ChooseModelsModal
                providerName={draft.name.trim() || draft.providerId}
                fetchedCatalog={editor.offeredModels}
                initialCheckedIds={draft.entries.map(e => e.id)}
                onCancel={editor.cancelOffered}
                onUpdateList={editor.chooseOffered}
            />
        )}
        {children}
    </div>
);
