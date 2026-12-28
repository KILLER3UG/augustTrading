import { useMemo, type FC } from 'react';
import type { PromptRegistryEntry } from '../../../constants/promptRegistry';
import { validatePromptOverride } from '../../../services/infrastructure/PromptOverrideService';
import { ChevronLeftIcon } from '../../shared/Icons';
import MarkdownContent from '../../shared/MarkdownContent';
import PromptDiffView from './PromptDiffView';
import { promptFileName } from './promptGroups';

/** The difference to the built-in text wins over the preview. With neither, the page shows the source. */
export interface PromptView {
    isDiff: boolean;
    isPreview: boolean;
}

interface PromptPageProps {
    entry: PromptRegistryEntry;
    /** What the models get: the trader's version, else the built-in one. */
    text: string;
    isEdited: boolean;
    view: PromptView;
    onView: (view: PromptView) => void;
    onBack: () => void;
    onReset: () => void;
}

/** One prompt, to read and to reset. To change it, the trader asks August in the field below the settings. */
const PromptPage: FC<PromptPageProps> = ({ entry, text, isEdited, view: { isDiff, isPreview }, onView, onBack, onReset }) => {
    const warnings = useMemo(() => validatePromptOverride(text), [text]);
    return (
        <div className="flex-1 min-h-0 flex flex-col">
            <button
                onClick={onBack}
                className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-6 self-start"
            >
                <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Back
            </button>
            <div className="flex items-start justify-between gap-3 mb-2">
                <h4 className="text-lg font-medium text-zinc-100 tracking-tight">
                    {promptFileName(entry)}
                </h4>
                <div className="flex items-center gap-2 shrink-0">
                    <button
                        onClick={() => onView({ isDiff: !isDiff, isPreview: false })}
                        className={`px-3 py-1.5 rounded-control text-ui-base transition-colors ${isDiff ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-100 hover:bg-surface-panel'}`}
                    >
                        Diff
                    </button>
                    <button
                        onClick={() => onView({ isDiff: false, isPreview: !isPreview })}
                        className="px-3 py-1.5 rounded-control text-ui-base text-zinc-400 hover:text-zinc-100 hover:bg-surface-panel transition-colors"
                    >
                        {isPreview ? 'Source' : 'Preview'}
                    </button>
                    {isEdited && (
                        <button
                            onClick={onReset}
                            className="px-3 py-1.5 rounded-control text-ui-base text-zinc-500 hover:text-zinc-200 transition-colors"
                        >
                            Reset
                        </button>
                    )}
                </div>
            </div>
            <p className="text-ui-base text-zinc-500 mb-4">{entry.description}</p>
            {warnings.length > 0 && (
                <ul className="mb-6 list-disc space-y-1 pl-5 text-ui-base text-zinc-400">
                    {warnings.map(w => (
                        <li key={w}>{w}</li>
                    ))}
                </ul>
            )}
            <div className="flex-1 min-h-[320px] rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
                {isDiff ? (
                    <PromptDiffView baseText={entry.fallback} currentText={text} />
                ) : isPreview ? (
                    <div className="flex-1 overflow-y-auto custom-scrollbar px-8 py-8 lg:px-10 lg:py-10">
                        <MarkdownContent content={text || '(empty prompt)'} className="text-ui-lede leading-8" />
                    </div>
                ) : (
                    <textarea
                        value={text}
                        readOnly
                        spellCheck={false}
                        className="flex-1 w-full resize-none bg-transparent px-8 py-8 lg:px-10 lg:py-10 text-ui-lede leading-8 text-zinc-200 font-mono focus:outline-none custom-scrollbar cursor-default"
                        placeholder="(empty override — the built-in default is used)"
                        aria-label={`Read-only view of ${entry.name}`}
                    />
                )}
            </div>
            <p className="shrink-0 text-ui-sm text-zinc-600 mt-4">
                {isEdited
                    ? 'An override is live (Reset restores the built-in). A change goes through the Tell August bar.'
                    : 'No override yet — the built-in default above is what models currently see.'}
            </p>
        </div>
    );
};

export default PromptPage;
