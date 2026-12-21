/**
 * backgroundCompaction — off-critical-path precomputed compaction controller
 * ported from OpenCode's `packages/core/src/session/compaction.ts`.
 *
 * Starts summarizing in the background once the conversation approaches
 * `PRECOMPUTE_LEAD_TOKENS` (60k) below the ceiling — ONLY while the provider's
 * prompt cache is still warm (within TTL minus `CACHE_MARGIN_MS`) — and holds
 * the summary beside a `keepId` anchor so automatic compaction can swap it in
 * instantaneously without a 30-60s mid-session freeze.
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

/**
 * Decide whether a background summary should start right now.
 * Returns false if already too far from ceiling, failed too many times, or
 * the provider prompt cache has already gone cold (no point burning uncached input).
 */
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

/** FNV-1a over role + text of every row: a cheap fingerprint of the exact
 *  rows a summary was made from, so a rewind or an edit is detectable without
 *  row ids. */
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
    /** How many rows the summary was made from, and their fingerprint. The
     *  summary is only valid while the conversation still starts with exactly
     *  these rows: a rewind, an edit or a delete changes them. */
    readonly coveredCount: number;
    readonly coveredPrint: string;
    readonly tailLimitTokens: number;
    /** Conversation size when the summary started: the tail a ready summary
     *  does NOT cover is whatever the conversation has grown by since. */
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
     * Kick off a background summary. Never awaits. Refuses (returns false) when
     * the session has used up its failures, a run is still in flight, or the
     * held summary still covers the conversation closely enough to be used.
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
     * Take a ready precomputed summary if the conversation still starts with
     * the rows it was made from and has not outgrown it by more than
     * `tailLimitTokens`. CONSUMES the held entry, hit or stale, so call it only
     * when the summary will be used (`shouldCompact` is true).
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
