/**
 * Errors of AI providers: reads the reason from an answer and turns it into a message for the trader. Addresses and
 * anything like a key are removed. The status stays readable for the code that tries again.
 */

import type { ProviderConfig } from '../../../types/provider';

export type ProviderError = Error & { status?: unknown; code?: unknown; providerMessage?: string };

const statusOf = (error: unknown): unknown => (error as { status?: unknown } | null | undefined)?.status;

/** The provider refused the request itself, so a simpler one may work. */
export const isRefusedRequest = (error: unknown): boolean => statusOf(error) === 400 || statusOf(error) === 422;

/** The trader stopped it, or it took too long. */
export const isAbortError = (error: unknown): boolean => {
    const err = error as { name?: string; code?: string } | null | undefined;
    return err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError';
};

export const providerError = (message: string, fields: { status?: unknown; code?: unknown } = {}): ProviderError => {
    const error = new Error(message) as ProviderError;
    if (fields.status !== undefined) error.status = fields.status;
    if (fields.code !== undefined) error.code = fields.code;
    return error;
};

/**
 * The provider's own reason from its answer. It never holds our key. Reads the known JSON shapes first, then the plain
 * text.
 */
function extractProviderErrorMessage(bodyText: string): string {
    const text = (bodyText || '').trim();
    if (!text) return '';
    try {
        const data = JSON.parse(text) as Record<string, unknown>;
        const errObj: unknown = data.error;
        const candidates: unknown[] = [
            errObj && typeof errObj === 'object' ? (errObj as Record<string, unknown>).message : errObj,
            data.message,
            data.detail,
            data.error,
        ];
        for (const c of candidates) {
            if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 400);
        }
    } catch { /* The text itself is the message. */ }
    return text.slice(0, 300);
}

/** Remove addresses and everything that looks like a key. */
function sanitizeProviderText(text: string): string {
    return (text || '')
        .replace(/https?:\/\/\S+/g, '[url]')
        .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, '***')
        .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***')
        .slice(0, 300);
}

/** The error for an answer with a bad status, with the provider's own words in it. */
export async function failedResponseError(config: ProviderConfig, response: Response): Promise<ProviderError> {
    const { status } = response;
    const name = config.name || 'Provider';
    const providerMessage = sanitizeProviderText(extractProviderErrorMessage(await response.text()));
    const error = providerError(
        providerMessage ? `${name} (${status}): ${providerMessage}` : `${name} request failed (${status}).`,
        { status },
    );
    error.providerMessage = providerMessage;
    return error;
}

/** The reason inside an answer that the dev proxy passed on. */
export function parseProviderErrorBody(raw: string): string {
    try {
        const parsed = JSON.parse(raw) as {
            error?: { message?: unknown; error?: { message?: unknown } };
            message?: unknown;
            detail?: unknown;
        } | null;
        const message = parsed?.error?.message || parsed?.error?.error?.message || parsed?.message || parsed?.detail;
        return typeof message === 'string' ? message.trim().slice(0, 300) : '';
    } catch {
        return raw.replace(/\s+/g, ' ').trim().slice(0, 300);
    }
}

/**
 * Node hides the real reason, such as "getaddrinfo ENOTFOUND api.example.com", inside `cause`. Goes four levels deep at
 * most.
 */
function errorCauseChain(error: unknown): string {
    const parts: string[] = [];
    let cause = (error as { cause?: unknown })?.cause;
    for (let depth = 0; cause && depth < 4; depth++) {
        const c = cause as { message?: string; code?: string };
        const message = sanitizeProviderText((c?.message || '').trim());
        const code = typeof c?.code === 'string' ? c.code.trim() : '';
        const piece = code && message ? `${code}: ${message}` : (code || message);
        if (piece && !parts.includes(piece)) parts.push(piece);
        cause = (cause as { cause?: unknown })?.cause;
    }
    return parts.join(' · ');
}

/** What each status means when the provider gave no reason. */
const adviceForStatus = (name: string, status: number): string => {
    if (status === 401) return `${name} (HTTP 401): invalid API key. Check your provider settings.`;
    if (status === 403) return `${name} (HTTP 403): access denied. Your API key may lack permissions or credits.`;
    if (status === 429) return `${name} (HTTP 429): rate limit or quota reached. Please wait and try again.`;
    if (status === 404) return `${name} (HTTP 404): model or endpoint not found. Check the base URL and model id.`;
    if (status >= 500) return `${name} (HTTP ${status}): server error. Try again later.`;
    return `${name}: request failed (${status}).`;
};

const UNREACHABLE = ['fetch', 'network', 'econnrefused', 'enotfound', 'failed to connect', 'certificate', 'tls'];

/** For an error without a status: what went wrong first, then the advice. */
const adviceWithoutStatus = (name: string, rawMessage: string, detail: string, cause: string): string => {
    const raw = rawMessage.toLowerCase();
    const prefix = detail ? `${name}: ${detail} — ` : `${name}: `;
    if (raw.includes('desktop provider bridge')) {
        return 'Desktop provider bridge is not loaded. Fully quit and restart the Electron app.';
    }
    // The desktop app reports a request that took too long this way.
    if (raw.includes('aborted') || raw.includes('timed out') || raw.includes('timeout')) {
        return `${prefix}request timed out. The provider may be overloaded — try again shortly.`;
    }
    if (UNREACHABLE.some(word => raw.includes(word))) {
        return `${prefix}could not reach the server. Check the base URL and your connection.`;
    }
    if (rawMessage && raw !== 'provider request failed.') {
        const sanitized = sanitizeProviderText(rawMessage);
        return cause ? `${name}: ${sanitized} · ${cause}` : `${name}: ${sanitized}`;
    }
    return cause ? `${name}: ${cause}` : `${name}: request failed.`;
};

/** The error to show the trader. A stop is passed on as it is. */
export function toFriendlyProviderError(error: unknown, providerName: string): unknown {
    if (isAbortError(error)) return error;

    const err = error as { status?: number; message?: string; providerMessage?: unknown } | null | undefined;
    const name = providerName || 'Provider';
    const status = typeof err?.status === 'number' ? err.status : undefined;

    const stated = typeof err?.providerMessage === 'string' ? err.providerMessage.trim() : '';
    if (stated) return providerError(`${name} (HTTP ${status ?? '—'}): ${stated}`, { status });

    const rawMessage = (err?.message || '').trim();
    const message = sanitizeProviderText(rawMessage);
    // "HTTP 400" only repeats the status.
    const isGeneric = !message
        || (status !== undefined && new RegExp(`^https?\\s*${status}$`, 'i').test(message))
        || /request failed/i.test(message);

    let friendly: string;
    if (status) {
        friendly = isGeneric ? adviceForStatus(name, status) : `${name} (HTTP ${status}): ${message}`;
    } else {
        const cause = errorCauseChain(err);
        friendly = adviceWithoutStatus(name, rawMessage, [isGeneric ? '' : message, cause].filter(Boolean).join(' · '), cause);
    }
    console.warn(`[GenericProviderService] ${name} request failed with status ${status ?? 'unknown'}`);
    return providerError(friendly, { status });
}
