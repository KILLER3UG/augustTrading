/** What went wrong in a run, and what the trader sees of it. */

import { Message } from '../../types';
import { ProviderConfig } from '../../types/provider';
import { isQuotaError } from '../../utils/errorUtils';
import { buildModelIdToName } from '../../utils/providerUtils';
import { settleMessageRow } from '../../utils/rowSettlement';
import { isRecord } from '../../utils/isRecord';

/** Ends the message that the answer was written in. Without any text it is removed. */
export const endUnfinishedAnswer = (messages: Message[], answerId: string, stopped: boolean): Message[] => messages.flatMap(m => {
    if (m.id !== answerId) return [m];
    return m.text.trim() ? [settleMessageRow(m, stopped ? 'stopped' : 'completed')] : [];
});

type RunFailureKind = 'rate-limit' | 'quota' | 'generic';

/** Anything can be thrown, also a text or null. */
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

/** Hides what looks like an API key, and cuts long texts. */
export const sanitizeFallbackErrorMessage = (rawMessage: string): string =>
    rawMessage.replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***').slice(0, 500);
