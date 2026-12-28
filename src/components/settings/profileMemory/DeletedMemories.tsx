import type { FC } from 'react';
import type { ProfileMemoryEntry } from '../../../services/learning/facts/fact';

interface DeletedMemoriesProps {
    deleted: ProfileMemoryEntry[];
    onRestore: (slug: string) => void;
}

/** The facts deleted in the last 30 days, which can still come back. */
const DeletedMemories: FC<DeletedMemoriesProps> = ({ deleted, onRestore }) => (
    <details className="mt-10 rounded-control border border-hairline bg-surface-page/30 px-2.5 py-2" data-testid="profile-memory-deleted">
        <summary className="cursor-pointer text-ui-dense text-zinc-500">
            Recently deleted ({deleted.length}) · 30-day undo
        </summary>
        <ul className="mt-2 border-t border-hairline">
            {deleted.map(e => (
                <li key={e.slug} className="flex items-center gap-2 border-b border-hairline py-1.5 last:border-0">
                    <span className="min-w-0 flex-1 truncate text-ui-dense text-zinc-400" title={e.description}>{e.description}</span>
                    <span className="shrink-0 text-ui-xs text-zinc-600">{String(e.deletedAt).slice(0, 10)}</span>
                    <button type="button" onClick={() => onRestore(e.slug)}
                        aria-label={`Restore memory ${e.slug}`} title="Restore"
                        className="shrink-0 rounded-control border border-hairline px-2 py-1 text-ui-2xs font-semibold text-zinc-300 transition-colors hover:border-line hover:text-zinc-100">
                        Restore
                    </button>
                </li>
            ))}
        </ul>
    </details>
);

export default DeletedMemories;
