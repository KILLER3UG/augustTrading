import React, { useRef } from 'react';
import { ProviderConfig } from '../../types/provider';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { ToggleSwitch } from '../shared/ToggleSwitch';
import { LoadingIcon, UploadIcon, BookmarkIcon } from '../shared/Icons';
import StrategyBookRow from './strategies/StrategyBookRow';
import { useStrategyBooks } from './strategies/useStrategyBooks';

interface StrategiesManagerProps {
    username?: string;
    providerConfigs?: ProviderConfig[];
    /** Reads scanned pages. */
    visionConfig?: ProviderConfig | null;
    /** Whether analysis prompts get the enabled books. */
    isStrategiesEnabled?: boolean;
    setIsStrategiesEnabled?: (enabled: boolean) => void;
    onOpenStrategyStudio?: () => void;
}

/** Settings → Strategies: trading books (PDF), summarized by a model into rules that every analysis can follow. */
const StrategiesManager: React.FC<StrategiesManagerProps> = ({
    username,
    providerConfigs = [],
    visionConfig = null,
    isStrategiesEnabled = false,
    setIsStrategiesEnabled,
    onOpenStrategyStudio,
}) => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const books = useStrategyBooks({ username: username || 'default', providerConfigs, visionConfig, confirm });
    const { docs } = books;
    const isProcessing = books.progress !== null;
    const fileInputRef = useRef<HTMLInputElement>(null);

    const chooseFile = async ({ target }: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
        const file = target.files?.[0];
        if (!file) return;
        await books.upload(file);
        // Empty again, so that the same file can be chosen twice.
        if (fileInputRef.current) fileInputRef.current.value = '';
    };

    return (
        <div className="h-full flex flex-col min-h-0">
            <div className="px-8 pt-[60px] pb-4 shrink-0 space-y-3 lg:px-10">
                <div className="flex items-start justify-between gap-3">
                    <div>
                        <h3 className="text-ui-lg font-semibold tracking-[-0.01em] text-zinc-100">Playbooks</h3>
                        <p className="text-ui-sm text-zinc-500 mt-2">
                            Upload trading books (PDF) — August summarizes them into playbooks you can toggle on for analysis.
                        </p>
                    </div>
                    {setIsStrategiesEnabled && (
                        <div className="shrink-0 flex items-center gap-2.5 rounded-control border border-hairline bg-surface-panel/60 px-3 py-2">
                            <div className="text-right">
                                <p className="text-ui-xs font-bold text-zinc-300">Inject into analysis</p>
                                <p className="text-ui-2xs text-zinc-600">{isStrategiesEnabled ? 'On — enabled books are used' : 'Off'}</p>
                            </div>
                            <ToggleSwitch checked={isStrategiesEnabled} onChange={() => setIsStrategiesEnabled(!isStrategiesEnabled)} label="Toggle strategy injection" />
                        </div>
                    )}
                </div>
                <div className="flex items-center gap-2">
                    {onOpenStrategyStudio && (
                        <button
                            type="button"
                            onClick={onOpenStrategyStudio}
                            className="inline-flex items-center gap-1.5 rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-sm font-medium text-zinc-100 transition-colors hover:border-line hover:bg-zinc-700"
                        >
                            Strategy Studio
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isProcessing}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-control bg-accent hover:bg-zinc-300 disabled:opacity-50 text-accent-ink text-ui-sm font-medium transition-colors"
                    >
                        <UploadIcon className="w-3.5 h-3.5" aria-hidden="true" />
                        {isProcessing ? 'Working…' : 'Upload PDF book'}
                    </button>
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".pdf,application/pdf"
                        className="hidden"
                        onChange={chooseFile}
                        aria-label="Upload a PDF book"
                    />
                    {isProcessing && (
                        <span className="inline-flex items-center gap-1.5 text-ui-xs text-zinc-400">
                            <LoadingIcon className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                            {books.progress}
                        </span>
                    )}
                    {!books.provider && !isProcessing && (
                        <span className="text-ui-xs text-zinc-400">No ready AI provider — uploads will summarize once one is enabled.</span>
                    )}
                </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-8 pb-6 lg:px-10 space-y-2.5">
                {books.isLoading ? (
                    <div className="flex justify-center py-10"><LoadingIcon className="w-6 h-6 text-zinc-500" aria-hidden="true" /></div>
                ) : docs.length === 0 ? (
                    <div className="rounded-bubble border border-dashed border-hairline bg-surface-panel/40 px-6 py-12 text-center">
                        <BookmarkIcon className="w-8 h-8 text-zinc-500 mx-auto mb-3" aria-hidden="true" />
                        <p className="text-ui-sm font-bold text-zinc-400">No playbooks yet</p>
                        <p className="text-ui-dense text-zinc-600 mt-1 max-w-sm mx-auto leading-relaxed">
                            Upload a trading PDF and August will summarize it into a playbook. Enable it and
                            analysis follows those rules automatically.
                        </p>
                    </div>
                ) : docs.map(doc => (
                    <StrategyBookRow
                        key={doc.id}
                        doc={doc}
                        isExpanded={books.expandedId === doc.id}
                        draft={books.drafts[doc.id] ?? doc.summary}
                        isBusy={isProcessing}
                        onToggleOpen={() => books.toggleOpen(doc.id)}
                        onDraftChange={text => books.setDraft(doc.id, text)}
                        onSave={() => books.saveEdit(doc)}
                        onToggleEnabled={() => books.toggleEnabled(doc)}
                        onResummarize={() => books.resummarize(doc)}
                        onDelete={() => books.remove(doc)}
                    />
                ))}
            </div>
            {ConfirmDialogComponent}
        </div>
    );
};

export default React.memo(StrategiesManager);
