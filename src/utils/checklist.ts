/**
 * The checklist before a trade, off by default (Settings). When on, it shows while a trade is logged, and what was
 * ticked is stored with the trade.
 */

export interface ChecklistItem {
    id: string;
    label: string;
}

/** FTMO-derived defaults from the research. */
export const DEFAULT_CHECKLIST: ChecklistItem[] = [
    { id: 'mental-state', label: 'Mental state checked (calm, not chasing)' },
    { id: 'news', label: 'High-impact news checked' },
    { id: 'sl-tp', label: 'SL/TP defined before entry' },
    { id: 'size', label: 'Size computed for this stop' },
    { id: 'invalidation', label: 'Invalidation known (what kills the thesis)' },
];

const PREF_KEY = 'trading_checklist_v1';

/**
 * At most this many items. The defaults and the newest own items stay. Applied when reading and writing; the list has
 * no times, so the order says which are oldest. Dropping some is reported.
 */
export const MAX_CHECKLIST_ITEMS = 30;

export interface ChecklistConfig {
    enabled: boolean;
    items: ChecklistItem[];
}

const valid = (raw: unknown): ChecklistConfig | null => {
    if (!raw || typeof raw !== 'object') return null;
    const c = raw as Partial<ChecklistConfig>;
    if (typeof c.enabled !== 'boolean' || !Array.isArray(c.items)) return null;
    const items = c.items.filter(i => i && typeof i.id === 'string' && typeof i.label === 'string');
    if (items.length === 0) return null;
    return { enabled: c.enabled, items };
};

const DEFAULT_IDS = new Set(DEFAULT_CHECKLIST.map(i => i.id));

/** Keeps the defaults and the newest own items, in their order. */
const fitChecklistItems = (items: ChecklistItem[]): { items: ChecklistItem[]; dropped: number } => {
    if (items.length <= MAX_CHECKLIST_ITEMS) return { items, dropped: 0 };
    const keep = new Array<boolean>(items.length).fill(false);
    let kept = 0;
    items.forEach((item, i) => {
        if (DEFAULT_IDS.has(item.id) && kept < MAX_CHECKLIST_ITEMS) {
            keep[i] = true;
            kept += 1;
        }
    });
    for (let i = items.length - 1; i >= 0 && kept < MAX_CHECKLIST_ITEMS; i -= 1) {
        if (!keep[i]) {
            keep[i] = true;
            kept += 1;
        }
    }
    return { items: items.filter((_, i) => keep[i]), dropped: items.length - kept };
};

const reportDropped = (dropped: number): void => {
    if (dropped > 0) {
        console.warn(`[checklist] dropped ${dropped} item(s) over the ${MAX_CHECKLIST_ITEMS}-item cap`);
    }
};

/** The stored checklist. A list that is too long is shortened here too. */
export const loadChecklistConfig = (): ChecklistConfig => {
    try {
        const raw = localStorage.getItem(PREF_KEY);
        const parsed = raw ? valid(JSON.parse(raw)) : null;
        if (parsed) {
            const fitted = fitChecklistItems(parsed.items);
            reportDropped(fitted.dropped);
            return fitted.dropped > 0 ? { ...parsed, items: fitted.items } : parsed;
        }
    } catch { /* fall through to defaults */ }
    return { enabled: false, items: DEFAULT_CHECKLIST };
};

export const saveChecklistConfig = (cfg: ChecklistConfig): ChecklistConfig => {
    const fitted = fitChecklistItems(cfg.items);
    reportDropped(fitted.dropped);
    const capped: ChecklistConfig = { ...cfg, items: fitted.items };
    try {
        localStorage.setItem(PREF_KEY, JSON.stringify(capped));
    } catch { /* best-effort */ }
    return capped;
};

/** How many were ticked, out of how many. `checked` has their ids. */
/** One recorded pre-trade checklist, per item. */
export interface ChecklistResult {
    done: number;
    total: number;
    /** Every item, ticked or not, so that one can see which was skipped. */
    items: Array<{ id: string; label: string; checked: boolean }>;
}

export const summarizeChecklist = (
    items: ChecklistItem[],
    checked: Set<string>,
): ChecklistResult => ({
    done: items.filter(i => checked.has(i.id)).length,
    total: items.length,
    items: items.map(i => ({ id: i.id, label: i.label, checked: checked.has(i.id) })),
});

