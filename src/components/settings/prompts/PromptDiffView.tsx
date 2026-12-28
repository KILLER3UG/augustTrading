import { useMemo, type FC } from 'react';
import { computeLineDiff } from '../../../utils/lineDiffCore';

/** The built-in text and the current text side by side, with the changed lines marked. */
const PromptDiffView: FC<{ baseText: string; currentText: string }> = ({ baseText, currentText }) => {
    const diff = useMemo(() => computeLineDiff(baseText, currentText), [baseText, currentText]);
    const changed = diff.added + diff.removed;
    return (
        <div className="flex-1 overflow-y-auto custom-scrollbar text-ui-sm font-mono leading-5">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-hairline bg-surface-panel px-4 py-2 text-ui-dense font-sans">
                <span className="text-zinc-500">Built-in default ← → your version</span>
                <span className={changed > 0 ? 'text-zinc-300' : 'text-zinc-500'}>
                    {changed > 0 ? `${changed} changed line${changed === 1 ? '' : 's'}` : 'identical'}
                </span>
            </div>
            {diff.lines.map((row, index) => (
                <div
                    key={index}
                    className={`grid grid-cols-2 gap-0 border-b border-hairline ${
                        row.kind !== 'context' ? 'bg-zinc-500/5' : ''
                    }`}
                >
                    <div className={`whitespace-pre-wrap break-words px-4 py-0.5 ${row.kind === 'removed' ? 'text-zinc-400' : 'text-zinc-500'} ${row.kind === 'added' ? 'opacity-40' : ''}`}>
                        {row.kind === 'added' ? '' : row.text}
                    </div>
                    <div className={`whitespace-pre-wrap break-words border-l border-hairline px-4 py-0.5 ${row.kind === 'added' ? 'text-zinc-200' : 'text-zinc-500'} ${row.kind === 'removed' ? 'opacity-40' : ''}`}>
                        {row.kind === 'removed' ? '' : row.text}
                    </div>
                </div>
            ))}
        </div>
    );
};

export default PromptDiffView;
