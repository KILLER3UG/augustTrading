/** What the trader does with a list of models: choose, sort, search and switch. */

import type { ModelCatalogEntry, ModelInputTypes } from '../../../types/provider';

/** A copy, so that editing the list never changes the saved or the fetched one. */
const copyOf = (entry: ModelCatalogEntry): ModelCatalogEntry => structuredClone(entry);

/** The trader's own settings win. The provider only fills in what is missing. */
const withDetails = (saved: ModelCatalogEntry, fetched: ModelCatalogEntry): ModelCatalogEntry => {
    const isSet = ([, value]: [string, unknown]): boolean => value !== undefined && value !== null;
    const { promptProfile: _profile, readinessBenchmark: _benchmark, ...details } = fetched;
    return copyOf({ ...details, ...Object.fromEntries(Object.entries(saved).filter(isSet)), id: saved.id });
};

/** Models that stay keep their place and their settings. New ones go at the end, and unticked ones are removed. */
export const mergeChosenModels = (
    saved: readonly ModelCatalogEntry[], fetched: readonly ModelCatalogEntry[], checkedIds: readonly string[],
): ModelCatalogEntry[] => {
    const checked = new Set(checkedIds.map(id => id.trim()).filter(Boolean));
    const fetchedById = new Map(fetched.map(entry => [entry.id, entry]));
    const chosen = new Map<string, ModelCatalogEntry>();
    for (const entry of saved) {
        if (!checked.has(entry.id) || chosen.has(entry.id)) continue;
        const details = fetchedById.get(entry.id);
        chosen.set(entry.id, details ? withDetails(entry, details) : copyOf(entry));
    }
    for (const id of checked) {
        if (chosen.has(id)) continue;
        chosen.set(id, copyOf(fetchedById.get(id) ?? { id, inputTypes: { text: true, image: false } }));
    }
    return [...chosen.values()];
};

/** Returns a new list. A target outside the list means its nearest end. */
export const reorderCatalogEntries = <T>(entries: readonly T[], from: number, to: number): T[] => {
    const copy = [...entries];
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= copy.length) return copy;
    const [moved] = copy.splice(from, 1);
    copy.splice(Math.max(0, Math.min(copy.length, to)), 0, moved);
    return copy;
};

export type CatalogModalFilter = 'all' | 'checked' | 'free' | 'vision' | 'tools';

/** Searches in the id and the name. */
export const filterCatalogModalItems = (
    items: readonly ModelCatalogEntry[],
    { query = '', filter = 'all', checkedSet }: { query?: string; filter?: CatalogModalFilter; checkedSet: ReadonlySet<string> },
): ModelCatalogEntry[] => {
    const wanted = query.trim().toLowerCase();
    const passes: Record<CatalogModalFilter, (item: ModelCatalogEntry) => boolean> = {
        all: () => true,
        checked: item => checkedSet.has(item.id),
        free: item => item.isFree === true,
        vision: item => item.inputTypes?.image === true,
        tools: item => item.supportsTools === true,
    };
    return items.filter(item => passes[filter](item)
        && [item.id, item.displayName ?? ''].some(text => text.toLowerCase().includes(wanted)));
};

/** A model must take text or images, so the last one can't be switched off. */
export const toggleInputModality = (
    current: ModelInputTypes | undefined, kind: 'text' | 'image', isOn: boolean,
): ModelInputTypes => {
    const before: ModelInputTypes = { text: current?.text ?? true, image: current?.image ?? false };
    const after = { ...before, [kind]: isOn };
    return after.text || after.image ? after : before;
};
