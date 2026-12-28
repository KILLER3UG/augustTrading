/** The classes that every text field and button of the library share. */
export const inputClass = 'min-w-0 flex-1 rounded-control border border-hairline bg-surface-panel px-3 py-1.5 text-ui-dense text-zinc-200 placeholder:text-zinc-600 focus:border-line focus:outline-none';
export const buttonClass = 'inline-flex items-center gap-1.5 rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-medium text-zinc-200 hover:border-line hover:bg-zinc-700';

/** The message below the library: what the last action did. */
export type LibraryNote = { kind: 'ok' | 'error'; text: string } | null;

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
