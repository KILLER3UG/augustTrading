import type { FC } from 'react';
import type { StrategyDoc } from '../../../services/infrastructure/StrategyService';
import { toneClass, TONE } from '../../../utils/runStatus';
import { ChevronDownIcon, RefreshIcon, TrashIcon } from '../../shared/Icons';
import StatusPill from '../../ui/StatusPill';

interface StrategyBookRowProps {
    doc: StrategyDoc;
    isExpanded: boolean;
    /** The text in the editor, saved or not. */
    draft: string;
    /** A book is being read or summarized. */
    isBusy: boolean;
    onToggleOpen: () => void;
    onDraftChange: (text: string) => void;
    onSave: () => void;
    onToggleEnabled: () => void;
    onResummarize: () => void;
    onDelete: () => void;
}

/** One book: its name and summary, and the editor when it is open. */
const StrategyBookRow: FC<StrategyBookRowProps> = ({
    doc, isExpanded, draft, isBusy, onToggleOpen, onDraftChange, onSave, onToggleEnabled, onResummarize, onDelete,
}) => (
    <div className={`rounded-bubble border transition-colors ${isExpanded ? 'border-zinc-700 bg-surface-panel' : 'border-hairline bg-surface-panel/60 hover:border-line'}`}>
        <button
            type="button"
            onClick={onToggleOpen}
            aria-expanded={isExpanded}
            className="w-full text-left px-4 py-3 flex items-start justify-between gap-3 group"
        >
            <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-ui-sm font-bold text-zinc-200 group-hover:text-white transition-colors">{doc.sourceName}</span>
                    <StatusPill tone={doc.enabled ? 'up' : 'neutral'} kicker>
                        {doc.enabled ? 'Enabled' : 'Disabled'}
                    </StatusPill>
                </div>
                <p className="text-ui-dense text-zinc-500 mt-1 leading-relaxed line-clamp-2" title={doc.summary}>{doc.summary}</p>
                <p className="text-ui-xs text-zinc-600 mt-1 font-figure">
                    {doc.pageCount} pages · {doc.charCount.toLocaleString()} chars · {new Date(doc.updatedAt).toLocaleDateString()}
                </p>
            </div>
            <ChevronDownIcon className={`w-4 h-4 text-zinc-600 shrink-0 transition-transform duration-[150ms] ease-[var(--ease-snappy)] ${isExpanded ? 'rotate-180' : ''}`} />
        </button>
        {isExpanded && (
            <div className="px-4 pb-4 pt-0 space-y-2.5">
                <textarea
                    value={draft}
                    onChange={(e) => onDraftChange(e.target.value)}
                    spellCheck={false}
                    className="w-full h-64 resize-y bg-surface-page border border-hairline rounded-control p-3 font-figure text-ui-dense leading-relaxed text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-accent/40 transition-colors whitespace-pre"
                    placeholder="AI summary — edit freely; your text is what the models see."
                    aria-label={`Edit strategies from ${doc.sourceName}`}
                />
                <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={onSave}
                            className="px-3 py-1.5 rounded-control bg-accent hover:bg-zinc-300 text-accent-ink text-ui-xs font-bold transition-colors"
                        >
                            Save
                        </button>
                        <button
                            type="button"
                            onClick={onToggleEnabled}
                            className="px-3 py-1.5 rounded-control border border-hairline text-zinc-400 hover:text-zinc-200 hover:border-line text-ui-xs font-bold first-letter:uppercase transition-colors"
                        >
                            {doc.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                            type="button"
                            onClick={onResummarize}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-control border border-hairline text-zinc-400 hover:text-zinc-200 hover:border-line disabled:opacity-50 text-ui-xs font-bold first-letter:uppercase transition-colors"
                        >
                            <RefreshIcon className="w-3 h-3" aria-hidden="true" />
                            Re-summarize
                        </button>
                    </div>
                    <button
                        type="button"
                        onClick={onDelete}
                        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-control border ${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative')} ${TONE.negative.hoverStrongSurface} text-ui-xs font-bold first-letter:uppercase transition-colors`}
                    >
                        <TrashIcon className="w-3 h-3" aria-hidden="true" />
                        Delete
                    </button>
                </div>
                <p className="text-ui-xs text-zinc-600">
                    {doc.enabled
                        ? 'Enabled — this summary is injected into every analysis prompt.'
                        : 'Disabled — the models do not see this summary.'}
                </p>
            </div>
        )}
    </div>
);

export default StrategyBookRow;
