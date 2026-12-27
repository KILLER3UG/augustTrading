/**
 * When the notebook should be reviewed by a model again: when its content changed and some time has passed. Without a
 * change never, however long it has been.
 */

export interface NotebookReviewState {
    at?: number;
    signature?: string;
}

export const NOTEBOOK_REVIEW_COOLDOWN_MS = 15 * 60_000;

export const notebookReviewDue = (
    prior: NotebookReviewState | null | undefined,
    signature: string,
    now: number,
    cooldownMs = NOTEBOOK_REVIEW_COOLDOWN_MS,
): boolean => {
    if (!prior) return true;
    if (prior.signature === signature) return false;
    return now - Number(prior.at ?? 0) >= cooldownMs;
};
