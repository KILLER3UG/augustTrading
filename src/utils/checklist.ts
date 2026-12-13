/**
 * Pre-trade checklist — FTMO-derived defaults, OFF by
 * default. The checklist rides the log-trade capture path: when enabled,
 * the capture modal shows the items as checkboxes and the completion count
 * is stored on the trade (`checklistCompleted`), feeding adherence stats.
 * Pure helpers here; the UI is DataCaptureModal, the toggle is in Settings.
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

/** The checklist's COUNT cap. Items are the defaults plus whatever the trader
 *  adds, and the list rides every trade capture; the store had no bound. 30 is
 *  far past a usable pre-trade list and keeps the blob small.
 *
 *  The cap KEEPS the defaults and the trader's NEWEST custom items, and it
 *  applies on BOTH paths: a write caps what it stores, and a read caps a legacy
 *  over-cap blob before it rides every capture. The stored list is
 *  append-ordered and carries no per-item timestamp, so position is the only
 *  recency record: the oldest custom items (the front of the custom run) go
 *  first. A path that drops items SAYS so instead of shrinking the list
 *  silently. */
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

/** Keep the defaults plus the NEWEST custom items, preserving stored order.
 *  A default is pinned by id; the remaining slots go to the tail, because the
 *  list is append-ordered and an item's position is its only recency record.
 *  The output is the input order minus the dropped oldest custom items. */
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

/** Read the stored checklist config (defaults: OFF, standard items). A legacy
 *  over-cap blob is fitted here too, so it cannot ride every capture. */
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

/**
 * Completion summary stored on the trade: how many items were checked and
 * of how many. `checked` is the set of item ids the user ticked.
 */
/** One recorded pre-trade checklist, per item. */
export interface ChecklistResult {
    done: number;
    total: number;
    /** Every item in checklist order, ticked or not. The COUNT could never say
     *  which guard was skipped — and "the loss came after skipping 'news
     *  checked'" is the only version of this that teaches anything. */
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

