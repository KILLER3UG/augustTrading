/** Deletes settings of older versions that no longer exist, at every start. */
import { removePreference } from './PreferencesService';

const REMOVED_KEYS = [
    'analyst_lens_config',
    'ensemble_model_selection',
    'custom_ensemble_prompt',
    'custom_lens_prompts',
    'last_moderator_pick_v1',
];

/** An older list of bots. Bots are now in `agents_bots_v1_<user>`, and the old ones aren't taken over. */
const REMOVED_PREFIXES = ['bots_v1_'];

export async function stripRemovedAppSettings(): Promise<void> {
    for (const key of REMOVED_KEYS) {
        // Older phone versions stored these twice, so also delete the copy in localStorage.
        try { await removePreference(key); } catch { /* best-effort */ }
        try {
            if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
        } catch { /* best-effort */ }
    }
    try {
        if (typeof localStorage !== 'undefined') {
            for (let i = localStorage.length - 1; i >= 0; i -= 1) {
                const key = localStorage.key(i);
                if (key && REMOVED_PREFIXES.some(prefix => key.startsWith(prefix))) {
                    localStorage.removeItem(key);
                }
            }
        }
    } catch { /* best-effort */ }
}
