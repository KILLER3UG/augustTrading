/**
 * What becomes of an answer that was arriving when its turn ends: stopped or failed with text is `interrupted`, failed
 * without text is an error, finished just ends. For both kinds of rows, `Message` and those of the dock.
 */

type RowSettleReason = 'completed' | 'stopped' | 'superseded' | 'interrupted' | 'failed';

interface SettleOptions {
    /** The failure reason, when there is one. */
    error?: string;
    /** Is there text already? */
    hasText?: boolean;
}

interface SettledFields {
    interrupted?: true;
    error?: string;
}

const settleFields = (reason: RowSettleReason, opts: SettleOptions = {}): SettledFields => {
    if (reason === 'completed') return {};
    if (reason === 'failed') {
        if (!opts.error) return { interrupted: true };
        return opts.hasText ? { error: opts.error, interrupted: true } : { error: opts.error };
    }
    return { interrupted: true };
};

/** Adapter for the Agents surface's `Message` shape. */
export const settleMessageRow = <T extends object>(
    row: T,
    reason: RowSettleReason,
    opts?: SettleOptions,
): T & { isStreaming: false } & SettledFields => ({ ...row, isStreaming: false, ...settleFields(reason, opts) });

/** Adapter for the dock's `LiveEntry` shape. */
export const settleDockEntry = <T extends object>(
    row: T,
    reason: RowSettleReason,
    opts?: SettleOptions,
): T & { streaming: false } & SettledFields => ({ ...row, streaming: false, ...settleFields(reason, opts) });
