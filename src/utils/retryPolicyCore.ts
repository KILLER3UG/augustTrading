/**
 * Which provider errors are worth another try, and how long to wait before it. Every retry in August uses these two
 * rules.
 */

type TransientErrorKind =
    | 'rate_limit'
    | 'upstream_provider'
    | 'server_5xx'
    | 'network'
    | 'billing_exhausted'
    | 'auth'
    | 'bad_request'
    | 'aborted';

interface TransientErrorClassification {
    retryable: boolean;
    kind: TransientErrorKind;
    /** From the provider's `Retry-After`. 0 means now. */
    retryAfterMs?: number;
}

/** Sent before the wait starts, so that the chat can show the progress. */
export interface RetryAttemptInfo {
    /** Counts from 1. */
    attempt: number;
    /** Without the first try. */
    maxRetries: number;
    delayMs: number;
    /** Such as `Rate-limited (HTTP 429)`. */
    reason: string;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const firstNumber = (...candidates: unknown[]): number | undefined => {
    for (const c of candidates) {
        if (typeof c === 'number' && Number.isFinite(c)) return c;
    }
    return undefined;
};

/** Some errors carry the status only in their text. */
const STATUS_TEXT_RE = /(?:https?\s*\(?\s*|\bfailed\s*\(\s*|\bstatus\s*[:=]\s*)(\d{3})\b/i;
const statusFromText = (lower: string): number | undefined => {
    const match = STATUS_TEXT_RE.exec(lower);
    if (!match) return undefined;
    const status = Number(match[1]);
    return Number.isFinite(status) ? status : undefined;
};

/** In milliseconds. A date can't be read, and then the normal wait applies. */
const extractRetryAfterMs = (err: Record<string, unknown> | null): number | undefined => {
    const headers = err?.headers as unknown;
    if (!headers) return undefined;
    let raw: unknown;
    if (typeof (headers as Headers).get === 'function') {
        raw = (headers as Headers).get('retry-after');
    } else if (typeof headers === 'object') {
        raw = (headers as Record<string, unknown>)['retry-after'];
    }
    const seconds = typeof raw === 'string' ? Number(raw.trim()) : typeof raw === 'number' ? raw : NaN;
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
};

/**
 * Try again after a rate limit, a server fault or a lost connection. Don't after a cancel, a timeout, an unpaid bill, a
 * wrong key or a malformed request, and not when the error is unknown.
 */
export const classifyTransientProviderError = (error: unknown): TransientErrorClassification => {
    const err = asRecord(error);
    // Some errors wrap the details one level down.
    const inner = asRecord(err?.error);
    const response = asRecord(err?.response);
    const name = typeof err?.name === 'string' ? err.name : '';
    const code: unknown = err?.code ?? inner?.code;

    // A request that used up its whole time would most likely do so again.
    if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR') {
        return { retryable: false, kind: 'aborted' };
    }

    const messageParts = [err?.message, inner?.message]
        .filter((part): part is string => typeof part === 'string' && part.length > 0);
    const lower = messageParts.join(' ').toLowerCase();

    // The same, when only the text says so.
    if (/\btimed? ?out\b|the operation was aborted/.test(lower)) {
        return { retryable: false, kind: 'aborted' };
    }

    const status = firstNumber(err?.status, response?.status, inner?.status) ?? statusFromText(lower);

    // Checked before the rate limit, because OpenAI sends 429 for an empty account too.
    if (
        status === 402
        || code === 'insufficient_quota'
        || lower.includes('insufficient_quota')
        || lower.includes('insufficient credits')
        || lower.includes('out of credits')
        || lower.includes('spend limit')
        || lower.includes('billing')
    ) {
        return { retryable: false, kind: 'billing_exhausted' };
    }

    // "Rate limit exceeded for your API key" is no wrong key, so the words "api key" alone don't count, and status 429
    // goes first.
    if (
        status !== 429
        && (status === 401
            || status === 403
            || /unauthorized|invalid api key|missing api key|incorrect api key|expired api key|authentication failed/.test(lower))
    ) {
        return { retryable: false, kind: 'auth' };
    }

    if (
        status === 429
        || code === 429
        || String(code) === '429'
        || String(code).includes('rate_limit')
        || /\b429\b/.test(lower)
        || lower.includes('rate limit')
        || lower.includes('too many requests')
    ) {
        return { retryable: true, kind: 'rate_limit', retryAfterMs: extractRetryAfterMs(err) };
    }

    // The gateway works, but the provider behind it failed.
    if (lower.includes('provider returned error') || lower.includes('upstream')) {
        return { retryable: true, kind: 'upstream_provider' };
    }

    if (
        (typeof status === 'number' && (status === 408 || status === 529 || status >= 500))
        || code === 'overloaded_error'
        || /overloaded|internal server error|bad gateway|service unavailable/.test(lower)
    ) {
        return { retryable: true, kind: 'server_5xx' };
    }

    if (
        /network|fetch|econnrefused|enotfound|econnreset|epipe|failed to connect|certificate|\btls\b|socket/.test(lower)
    ) {
        return { retryable: true, kind: 'network' };
    }

    // Everything else, also 400, 404 and 422.
    return { retryable: false, kind: 'bad_request' };
};

/** For the progress line. */
export const transientErrorLabel = (error: unknown, kind: TransientErrorKind): string => {
    const err = asRecord(error);
    const inner = asRecord(err?.error);
    const response = asRecord(err?.response);
    const lower = [err?.message, inner?.message]
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
        .toLowerCase();
    const status = firstNumber(err?.status, response?.status, inner?.status) ?? statusFromText(lower);
    switch (kind) {
        case 'rate_limit':
            return status ? `Rate-limited (HTTP ${status})` : 'Rate-limited';
        case 'server_5xx':
            return status ? `Server error (HTTP ${status})` : 'Server error';
        case 'upstream_provider':
            return 'Upstream provider error';
        case 'network':
            return 'Network error';
        case 'billing_exhausted':
            return 'Billing exhausted';
        case 'auth':
            return status ? `Auth error (HTTP ${status})` : 'Auth error';
        case 'bad_request':
            return status ? `Bad request (HTTP ${status})` : 'Bad request';
        case 'aborted':
            return 'Aborted';
    }
};

interface RetryDelayInput {
    /** Counts from 1. */
    attempt: number;
    retryAfterMs?: number;
    /** 1 second by default. */
    baseMs?: number;
    /** 15 seconds by default. */
    maxMs?: number;
    /** 0 to 1. Tests pass their own. */
    jitterFn?: () => number;
}

/**
 * How long to wait, in milliseconds. What the provider asks for goes first, up to 30 seconds. Otherwise the wait grows
 * from 1 to 15 seconds, 20% up or down, so that several models don't all come back at once.
 */
export const computeRetryDelayMs = (input: RetryDelayInput): number => {
    const { retryAfterMs, baseMs = 1000, maxMs = 15_000, jitterFn = Math.random } = input;
    const attempt = Math.max(1, Math.floor(input.attempt));

    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
        if (retryAfterMs <= 0) return 0;
        return Math.round(Math.min(Math.max(retryAfterMs, 250), 30_000));
    }

    const relativeSteps = [1, 2, 4, 8, 12];
    const base = attempt <= relativeSteps.length
        ? Math.min(baseMs * relativeSteps[attempt - 1], maxMs)
        : maxMs;
    const jitter = 1 + (Math.min(Math.max(jitterFn(), 0), 1) * 2 - 1) * 0.2;
    return Math.round(Math.max(base * jitter, 0));
};

/** Such as `Rate-limited (HTTP 429) — retrying KiloCode (2/10) in 2.0s…`. */
export const formatRetryProgressLine = (provider: string, info: RetryAttemptInfo): string =>
    `${info.reason} — retrying ${provider} (${info.attempt}/${info.maxRetries}) in ${(info.delayMs / 1000).toFixed(1)}s…`;
