/**
 * Writes the summary of a conversation early, from 60k tokens before the limit, so that nobody waits when it is needed.
 * Only while the provider still has the conversation in its cache, because it costs more afterwards.
 */

export const PRECOMPUTE_LEAD_TOKENS = 60_000;
export const CACHE_LIFETIME_MS = 5 * 60_000;
export const CACHE_MARGIN_MS = 30_000;
export const PRECOMPUTED_TAIL_SHARE = 0.4;
export const PRECOMPUTE_MAX_FAILURES = 2;

export interface PrecomputeDecisionInput {
    readonly currentTokens: number;
    readonly ceilingTokens: number;
    readonly lastResponseAtMs: number | null;
    readonly nowMs: number;
    readonly cacheTtlMs?: number;
    readonly failures?: number;
}

/** Start now? No when the limit is far, after too many failures, or when the cache has run out. */
export function shouldStartPrecompute(input: PrecomputeDecisionInput): boolean {
    if ((input.failures ?? 0) >= PRECOMPUTE_MAX_FAILURES) return false;
    if (input.ceilingTokens <= 0 || input.currentTokens <= 0) return false;
    const leadStart = Math.max(0, input.ceilingTokens - PRECOMPUTE_LEAD_TOKENS);
    if (input.currentTokens < leadStart) return false;
    if (input.lastResponseAtMs === null) return false;
    const ttl = input.cacheTtlMs ?? CACHE_LIFETIME_MS;
    const remainingCacheMs = input.lastResponseAtMs + ttl - input.nowMs;
    return remainingCacheMs >= CACHE_MARGIN_MS;
}

export interface PrecomputedSummary {
    readonly sessionId: string;
    readonly keepId: string;
    readonly summaryText: string;
    readonly createdAt: number;
    readonly tailLimitTokens: number;
}

/** The part of a transcript row a summary is built from. */
export interface CoverableMessage {
    readonly role: string;
    readonly content: unknown;
}

/** A short code for these messages. It changes when one is edited or removed. */
export function fingerprintRows(rows: readonly CoverableMessage[]): string {
    let h = 0x811c9dc5;
    const feed = (text: string): void => {
        for (let i = 0; i < text.length; i += 1) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
    };
    for (const row of rows) {
        feed(row.role);
        feed('\u0000');
        feed(typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? ''));
        feed('\u0001');
    }
    return `${rows.length}:${h.toString(16)}`;
}

interface PendingEntry {
    readonly keepId: string;
    /** The messages the summary is about. It is valid only while the conversation still starts with exactly these. */
    readonly coveredCount: number;
    readonly coveredPrint: string;
    readonly tailLimitTokens: number;
    /** How large the conversation was then. What came later isn't in the summary. */
    readonly startedAtTokens: number;
    /** True until `summarize` settles, so a second run never overlaps it. */
    running: boolean;
    readonly promise: Promise<PrecomputedSummary | null>;
    ready?: PrecomputedSummary;
    failures: number;
}

export class BackgroundCompactionStore {
    private readonly entries = new Map<string, PendingEntry>();

    getFailures(sessionId: string): number {
        return this.entries.get(sessionId)?.failures ?? 0;
    }

    /**
     * Starts a summary without waiting for it. False after too many failures, while one is running, or when the last
     * one is still good.
     */
    schedule(params: {
        sessionId: string;
        keepId: string;
        ceilingTokens: number;
        currentTokens: number;
        /** The conversation as it stands now: the rows the summary is made from. */
        covered: readonly CoverableMessage[];
        summarize: () => Promise<string>;
    }): boolean {
        const existing = this.entries.get(params.sessionId);
        if (existing) {
            if (existing.failures >= PRECOMPUTE_MAX_FAILURES) return false;
            if (existing.running) return false;
            if (existing.ready && !this.isStale(existing, params.currentTokens, params.covered)) return false;
        }
        const prevFailures = existing?.failures ?? 0;
        const tailLimitTokens = Math.max(4_000, Math.floor(params.ceilingTokens * PRECOMPUTED_TAIL_SHARE));

        const entry: PendingEntry = {
            keepId: params.keepId,
            coveredCount: params.covered.length,
            coveredPrint: fingerprintRows(params.covered),
            tailLimitTokens,
            startedAtTokens: params.currentTokens,
            running: true,
            failures: prevFailures,
            promise: params.summarize()
                .then(text => {
                    entry.running = false;
                    const clean = text.trim();
                    if (!clean) {
                        entry.failures += 1;
                        return null;
                    }
                    const ready: PrecomputedSummary = {
                        sessionId: params.sessionId,
                        keepId: params.keepId,
                        summaryText: clean,
                        createdAt: Date.now(),
                        tailLimitTokens,
                    };
                    entry.ready = ready;
                    return ready;
                })
                .catch(() => {
                    entry.running = false;
                    entry.failures += 1;
                    return null;
                }),
        };
        this.entries.set(params.sessionId, entry);
        return true;
    }

    private isStale(entry: PendingEntry, currentTokens: number, messages: readonly CoverableMessage[]): boolean {
        if (currentTokens - entry.startedAtTokens > entry.tailLimitTokens) return true;
        if (messages.length < entry.coveredCount) return true;
        return fingerprintRows(messages.slice(0, entry.coveredCount)) !== entry.coveredPrint;
    }

    /**
     * Returns the summary if it is still valid and not too old. It is gone afterwards either way, so call this only
     * when it will be used.
     */
    takeReady(sessionId: string, currentTokens: number, messages: readonly CoverableMessage[]): PrecomputedSummary | null {
        const entry = this.entries.get(sessionId);
        if (!entry?.ready) return null;
        if (this.isStale(entry, currentTokens, messages)) {
            this.entries.delete(sessionId);
            return null;
        }
        const result = entry.ready;
        this.entries.delete(sessionId);
        return result;
    }

    clear(sessionId?: string): void {
        if (!sessionId) this.entries.clear();
        else this.entries.delete(sessionId);
    }
}

export const backgroundCompactionStore = new BackgroundCompactionStore();
