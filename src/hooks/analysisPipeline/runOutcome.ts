/**
 * How a failed or stopped run is classified and shown. Pure helpers: the hook's
 * catch block decides what to do with the result.
 */

import { Message } from '../../types';
import { ProviderConfig } from '../../types/provider';
import { isQuotaError } from '../../utils/errorUtils';
import { buildModelIdToName } from '../../utils/providerUtils';
import { settleMessageRow } from '../../utils/rowSettlement';
import { isRecord } from '../../utils/isRecord';

/** Settle the streaming bubble: keep the text that arrived, or remove the bubble
 *  if there is none. Other messages are untouched. */
export const mapRunFailureMessages = (prev: Message[], ctx: {
    /** The streaming bubble, if one was open. */
    casualMessageId?: string | null;
    /** The trader pressed Stop, so the answer is marked interrupted, not complete. */
    cancelled?: boolean;
}): Message[] => prev.map(m => {
    if (ctx.casualMessageId && m.id === ctx.casualMessageId) {
        if (!m.text.trim()) return null;
        return settleMessageRow(m, ctx.cancelled ? 'stopped' : 'completed');
    }
    return m;
}).filter((m): m is Message => m !== null);

/** How the catch path treats a run failure, after the cancel check. */
type RunFailureKind = 'rate-limit' | 'quota' | 'generic';

/** A thrown value can be anything (`throw 'x'`, null): read only what is there. */
const thrownFields = (error: unknown): { status?: unknown; message: string; model?: unknown } => {
    if (!isRecord(error)) return { message: typeof error === 'string' ? error : '' };
    return { status: error.status, message: typeof error.message === 'string' ? error.message : '', model: error.model };
};

/** Rate limits come first, because `isQuotaError` also accepts status 429. */
export const classifyRunFailure = (thrown: unknown): RunFailureKind => {
    const error = thrownFields(thrown);
    if (error.status === 429 || error.message.includes('Too Many Requests')) return 'rate-limit';
    if (isQuotaError(error)) return 'quota';
    return 'generic';
};

/** The display name of the model a quota error is about, or an empty string. */
export const resolveQuotaFlaggedModel = (
    thrown: unknown,
    providerConfigs: ProviderConfig[],
    enabledProviders: ReadonlyArray<{ name: string; model: string }>,
): string => {
    const error = thrownFields(thrown);
    const quotaModelNames = buildModelIdToName(providerConfigs);
    let flaggedModel = '';
    enabledProviders.forEach(p => {
        if (error.message.toLowerCase().includes(p.name.toLowerCase()) || error.model === p.model) {
            flaggedModel = quotaModelNames[p.model] || p.model;
        }
    });
    return flaggedModel;
};

/** Mask anything that looks like an API key, and limit the length. */
export const sanitizeFallbackErrorMessage = (rawMessage: string): string =>
    rawMessage.replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***').slice(0, 500);
