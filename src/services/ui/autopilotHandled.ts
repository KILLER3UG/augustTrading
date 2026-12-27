/**
 * Remembers which plans the trader is done with, so their results are not detected and shown again after a restart.
 * Each profile has its own lists, all saved under one key.
 */
import { getPreferenceObject, PREF_KEYS, setPreferenceObject } from '../infrastructure/PreferencesService';

/** Kept per list, in memory and on disk alike. If disk kept fewer, old results would come back after a restart. */
const MAX_IDS = 2000;

/** How a plan was handled. `shadowNotified` means its result was shown but not logged, because results are in shadow mode. */
type HandledAs = 'processed' | 'dismissed' | 'shadowNotified';
type SavedLists = Partial<Record<HandledAs, string[]>>;

const strings = (list: unknown): string[] =>
    Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];

/** The old format was one pair of lists without a profile name. */
const isOldFormatKey = (key: string): boolean => key === 'processed' || key === 'dismissed';

/** Every profile's lists. Damaged entries are dropped. */
const readProfiles = (stored: unknown): Record<string, SavedLists> => {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored)
        .filter(([key, value]) => !isOldFormatKey(key) && Array.isArray(value?.processed) && Array.isArray(value?.dismissed))
        .map(([key, value]) => [key, {
            processed: strings(value.processed),
            dismissed: strings(value.dismissed),
            shadowNotified: strings(value.shadowNotified),
        }]));
};

const readStored = (): Promise<SavedLists | null> => getPreferenceObject<SavedLists>(PREF_KEYS.OUTCOME_AUTOPILOT_STATE);

export class HandledPlans {
    private readonly lists: Record<HandledAs, Set<string>> = {
        processed: new Set(), dismissed: new Set(), shadowNotified: new Set(),
    };
    /** Results shown before a profile had loaded. */
    private readonly shownEarly = new Set<string>();
    /** Saves run one after another. Two at once would each write back the other's old lists. */
    private saving: Promise<void> = Promise.resolve();

    has(id: string, ...as: HandledAs[]): boolean {
        return as.some(list => this.lists[list].has(id));
    }

    add(id: string, as: HandledAs): void {
        this.lists[as].add(id);
        this.trim();
    }

    /** Keeps a shown result through the next `load`, which replaces the lists. */
    keepThroughLoad(id: string): void {
        this.shownEarly.add(id);
    }

    clear(): void {
        Object.values(this.lists).forEach(list => list.clear());
    }

    /** Adds the saved lists of a profile. Returns false, and adds nothing, when `isCurrent` says another load replaced it. */
    async load(user: string, isCurrent: () => boolean): Promise<boolean> {
        await this.saving;
        const stored = await readStored();
        if (!isCurrent()) return false;
        // Lists in the old format go to the first profile that loads them.
        const isOldFormat = !!stored && (Array.isArray(stored.processed) || Array.isArray(stored.dismissed));
        const mine = isOldFormat
            ? { processed: stored.processed, dismissed: stored.dismissed }
            : readProfiles(stored)[user];
        for (const [as, ids] of Object.entries(mine ?? {})) ids?.forEach(id => this.lists[as as HandledAs].add(id));
        this.shownEarly.forEach(id => this.lists.shadowNotified.add(id));
        this.shownEarly.clear();
        if (mine) this.trim();
        if (isOldFormat && user) void this.save(user);
        return true;
    }

    save(user: string): Promise<void> {
        const mine: SavedLists = {
            processed: [...this.lists.processed],
            dismissed: [...this.lists.dismissed],
            shadowNotified: [...this.lists.shadowNotified],
        };
        return this.queue('save', async () => {
            await setPreferenceObject(PREF_KEYS.OUTCOME_AUTOPILOT_STATE, { ...readProfiles(await readStored()), [user]: mine });
        });
    }

    /** Deletes a profile's saved lists. */
    forget(user: string): void {
        void this.queue('clear', async () => {
            const profiles = readProfiles(await readStored());
            if (!(user in profiles)) return;
            delete profiles[user];
            await setPreferenceObject(PREF_KEYS.OUTCOME_AUTOPILOT_STATE, profiles);
        });
    }

    private queue(what: string, job: () => Promise<void>): Promise<void> {
        this.saving = this.saving.then(job).catch(err => console.warn(`[OutcomeAutopilot] Failed to ${what} state:`, err));
        return this.saving;
    }

    private trim(): void {
        for (const list of Object.values(this.lists)) {
            const extra = list.size - MAX_IDS;
            if (extra > 0) [...list].slice(0, extra).forEach(id => list.delete(id));
        }
    }
}
