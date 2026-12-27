/**
 * Lets the model read the notebook and write advice for the trader in `profile/suggestions.md`.
 *
 * That file stays switched off and is never shown to a model. Nobody checks the advice, and a model that read it back would
 * take its own opinion for evidence.
 */

import { ProviderConfig } from '../../types/provider';
import { getQuickResponse } from '../providers/GenericAnalysisService';
import { sanitizeAIResponse } from '../../utils/sanitizers';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { NOTEBOOK_REVIEW_COOLDOWN_MS, notebookReviewDue, type NotebookReviewState } from '../../utils/notebookReviewGate';
import { createMemoryFileUnlocked, updateMemoryFileUnlocked } from './notebook/notebookFiles';
import { getMemoryFilesIndex, SUGGESTIONS_FILE_NAME } from './notebook/notebookMap';
import { getMemoryFiles } from './notebook/notebookState';
import { withSilentMemoryPersist } from './notebook/saveNotebook';

const REVIEW_SYSTEM = `You are the trader's notebook reviewer. Read the CURRENT NOTEBOOK index (folders, files, excerpts). Suggest what the trader should do next. Do not rewrite files yourself.

Cover:
- Contradictions or duplicates to merge
- Stale or empty files to edit or drop
- Missing playbooks given what is already logged
- Skills/rules that look weak or unused
- One short priority list (max 7 bullets)

Write markdown the trader will open as suggestions.md. No JSON. No chain-of-thought. Start with "# Suggestions". Keep it under 800 words.`;

let inFlight: Promise<boolean> | null = null;

/** When the last review ran and what the notebook looked like. It runs again only after a change and a pause. */
const REVIEW_STATE_KEY = (user: string): string => `memory_review_v1:${user}`;
const REVIEW_COOLDOWN_MS = NOTEBOOK_REVIEW_COOLDOWN_MS;

/** FNV-1a. Only used to see whether the text changed. */
const indexSignature = (text: string): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
};

export const runNotebookReview = async (
    username: string,
    config: ProviderConfig | null | undefined,
): Promise<boolean> => {
    if (!config?.apiKey) return false;
    if (inFlight) return inFlight;

    const work = (async (): Promise<boolean> => {
        const index = getMemoryFilesIndex();
        if (!index || index.includes('empty notebook')) return false;
        const signature = indexSignature(index);
        const stateKey = REVIEW_STATE_KEY(username);
        const prior = await getPreferenceObject<NotebookReviewState>(stateKey);
        const now = Date.now();
        if (!notebookReviewDue(prior, signature, now, REVIEW_COOLDOWN_MS)) return false;
        // Saved before the call, so many changes in one minute do not each start a review.
        await setPreferenceObject(stateKey, { at: now, signature });
        const raw = await getQuickResponse(
            config,
            `CURRENT NOTEBOOK:\n${index}\n\nWrite suggestions.md for this trader.`,
            [],
            REVIEW_SYSTEM,
        );
        const body = sanitizeAIResponse(raw || '').trim();
        if (!body || body.length < 40) return false;
        const dateStr = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const content = body.startsWith('#')
            ? body
            : `# Suggestions\n> Memory model review · ${dateStr}\n\n${body}`;
        const folder = getMemoryFiles().folders.find(f => f.name === 'profile');
        if (!folder) return false;
        const existing = getMemoryFiles().files.find(
            f => f.folderId === folder.id && f.name === SUGGESTIONS_FILE_NAME,
        );
        await withSilentMemoryPersist(async () => {
            // A new file starts switched on, so it is switched off right after. The silent save keeps this from
            // starting another review.
            if (existing) {
                await updateMemoryFileUnlocked(existing.id, { content, enabled: false }, username);
            } else {
                const created = await createMemoryFileUnlocked(folder.id, SUGGESTIONS_FILE_NAME, content, username, true);
                await updateMemoryFileUnlocked(created.id, { enabled: false }, username);
            }
        });
        return true;
    })();

    inFlight = work.finally(() => { inFlight = null; });
    return inFlight;
};
