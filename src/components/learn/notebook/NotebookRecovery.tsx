import React from 'react';
import type { NotebookCorruptSidecar } from '../../../services/learning/notebook/corruptCopies';

interface NotebookRecoveryProps {
    corruptSidecars: NotebookCorruptSidecar[];
    onRestore: (sidecar: NotebookCorruptSidecar) => Promise<void>;
}

/** The copies of a notebook that could not be read, each with a button to bring it back. */
export const NotebookRecovery: React.FC<NotebookRecoveryProps> = ({ corruptSidecars, onRestore }) => (
    <div className="shrink-0 mb-6 rounded-bubble border border-zinc-500/30 bg-zinc-500/[0.06] p-4" data-testid="notebook-recovery">
        <p className="text-ui-base font-semibold text-zinc-300">A notebook copy was preserved</p>
        <p className="mt-1 text-ui-sm text-zinc-400">
            The loader could not verify the notebook and kept a sidecar copy. Your stored notebook was not overwritten.
        </p>
        <div className="mt-2 space-y-1.5">
            {corruptSidecars.map(s => (
                <div key={s.key} className="flex items-center justify-between gap-3 rounded-control border border-hairline bg-surface-panel/60 px-2.5 py-1.5">
                    <span className="font-figure text-ui-xs text-zinc-400">
                        {s.capturedAt ? new Date(s.capturedAt).toLocaleString() : s.key}
                        {s.reason ? ` · ${s.reason}` : ''}
                        {s.bytes ? ` · ${s.bytes.toLocaleString()} chars` : ''}
                    </span>
                    <button
                        type="button"
                        onClick={() => { void onRestore(s); }}
                        className="shrink-0 rounded-control bg-zinc-600/90 px-2.5 py-1 text-ui-dense font-medium text-white hover:bg-zinc-500"
                    >
                        Restore this copy
                    </button>
                </div>
            ))}
        </div>
    </div>
);
