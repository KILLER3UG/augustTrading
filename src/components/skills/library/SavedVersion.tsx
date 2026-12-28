import React from 'react';
import type { SkillEditorState } from './useSkillEditor';

interface SavedVersionProps {
    conflict: NonNullable<SkillEditorState['conflict']>;
    onAdopt: () => void;
}

/** The stored skill, shown under a draft that started from an older version. */
export const SavedVersion: React.FC<SavedVersionProps> = ({ conflict, onAdopt }) => (
    <section className="space-y-2 border-t border-hairline pt-3" aria-label="Current saved version">
        <h4 className="text-ui-dense font-bold text-zinc-400">Current saved version · {conflict.version}</h4>
        <p className="text-ui-dense text-zinc-400">Your draft above is unchanged. Reconcile it with the saved content below, then use the current version before saving.</p>
        <p className="text-ui-base text-zinc-200">Title: {conflict.name || '(no title)'}</p>
        <p className="whitespace-pre-wrap text-ui-dense text-zinc-400">Description: {conflict.description || '(no description)'}</p>
        <pre className="overflow-auto whitespace-pre-wrap break-words rounded-control border border-hairline bg-surface-page p-3 font-mono text-ui-dense text-zinc-300">{conflict.body || '(empty body)'}</pre>
        <button
            type="button"
            onClick={onAdopt}
            title="Keep your reconciled draft and adopt only the saved version token"
            className="rounded-control border border-hairline px-2 py-1 text-ui-dense text-zinc-300 hover:bg-white/5"
        >
            Use current version
        </button>
    </section>
);
