/**
 * systemPrefixCore — frozen system-prefix + `<system-update>` delta protocol.
 *
 * Mutating the leading `system` prompt on every turn (when skills, memory
 * slices, or chart context change) invalidates provider KV prompt caches for
 * the entire conversation. This module keeps the session's initial system
 * prefix BYTE-IDENTICAL across turns and emits compact `<system-update>` delta
 * messages only for dynamic sections that differ from that frozen prefix.
 *
 * The comparison is with the FROZEN text, never with "what was sent last turn":
 * a delta is not a transcript row, so the next request is rebuilt without it and
 * the frozen prefix is the only earlier version the model can still see. It also
 * makes a prepared prompt free to throw away — an aborted or failed turn has
 * recorded nothing, and its retry gets the same delta.
 */

export interface SystemSection {
    readonly key: string;
    readonly content: string;
}

interface SessionPrefixState {
    /** The standing instructions the prefix was frozen from. A different base
     *  (mode, prompt profile, constitution) ends the freeze. */
    readonly staticBase: string;
    /** Frozen system prompt string established on the session's first turn. */
    readonly frozenSystem: string;
    /** Content per dynamic section key AS FROZEN in `frozenSystem`. */
    readonly sections: ReadonlyMap<string, string>;
    /** The delta last prepared, and how many turns in a row it was the same. */
    lastDelta: string | null;
    sameDeltaTurns: number;
}

const MAX_TRACKED_SESSIONS = 128;
const sessionPrefixes = new Map<string, SessionPrefixState>();

const touch = (sessionId: string, state: SessionPrefixState): void => {
    sessionPrefixes.delete(sessionId);
    sessionPrefixes.set(sessionId, state);
    if (sessionPrefixes.size > MAX_TRACKED_SESSIONS) {
        const oldest = sessionPrefixes.keys().next().value;
        if (oldest !== undefined) sessionPrefixes.delete(oldest);
    }
};

export interface RefreezeInput {
    /** Size of the frozen prefix, which the provider serves from its cache. */
    readonly frozenChars: number;
    /** Size of the delta, sent uncached every turn until the prefix is refrozen. */
    readonly deltaChars: number;
    /** Turns in a row this exact delta was needed, this one included. 1 means it
     *  just changed; context that moves every turn never gets past 1. */
    readonly sameDeltaTurns: number;
    /** Size of the history sent behind the prefix. A new prefix makes the
     *  provider re-read it uncached too. 0 when the caller does not know it. */
    readonly historyChars?: number;
}

/** A delta must survive this many turns before a refreeze is considered, so a
 *  one-off change, however large, never pays for a re-read on its own. */
const MIN_SAME_DELTA_TURNS = 3;

/**
 * Whether to freeze a new prefix now instead of sending the same delta again.
 * Refreezing stops the repeat, but the provider re-reads the system prompt AND
 * the whole history behind it once, uncached.
 *
 * The break-even rule: keep paying the delta until what it has cost so far
 * equals one refreeze, then refreeze. Nobody knows how long a delta will last,
 * and this rule never pays more than about twice the best choice made with
 * hindsight. Characters stand in for tokens, and cache price weights are left
 * out (they differ by provider and are within ~1.3× of each other here).
 */
export const shouldRefreeze = ({ frozenChars, deltaChars, sameDeltaTurns, historyChars = 0 }: RefreezeInput): boolean => {
    if (sameDeltaTurns < MIN_SAME_DELTA_TURNS) return false;
    return sameDeltaTurns * deltaChars >= frozenChars + historyChars;
};

export interface PreparedSystemPrompt {
    /** Byte-stable system prompt to place at `messages[0]`. */
    readonly system: string;
    /** Compact `<system-update>` delta string to inject in the user/harness stream, or null when unchanged. */
    readonly delta: string | null;
    /** Section keys included in `delta` (empty on turn 1 or when unchanged). */
    readonly changedKeys: readonly string[];
}

/**
 * Assemble a cache-friendly system prompt for `sessionId`.
 *  - Turn 1 (unseen session), or a changed `staticBase`: freezes `staticBase +
 *    dynamicSections` as the session's canonical system prefix.
 *  - Turns 2..N: returns the exact frozen system prefix byte-for-byte, plus a
 *    compact `<system-update>` block containing ONLY sections whose content
 *    differs from the frozen prefix (or `null` when none does). The block
 *    repeats every turn until the prefix is frozen again, or until repeating it
 *    has cost more than a refreeze would (`shouldRefreeze`).
 */
export function prepareStableSystemPrompt(
    sessionId: string,
    staticBase: string,
    dynamicSections: readonly SystemSection[],
    /** Characters of history the request carries behind the prefix: the cost
     *  of a refreeze beyond the prompt itself. */
    historyChars = 0,
): PreparedSystemPrompt {
    const cleanKey = sessionId.trim();
    const nonEmpty = dynamicSections
        .map(s => ({ key: s.key.trim(), content: s.content.trim() }))
        .filter(s => s.key.length > 0 && s.content.length > 0);

    const joinedDynamic = nonEmpty.map(s => s.content).join('\n\n');
    const fullNow = joinedDynamic ? `${staticBase.trimEnd()}\n\n${joinedDynamic}` : staticBase;

    if (!cleanKey) {
        return { system: fullNow, delta: null, changedKeys: [] };
    }

    const freeze = (): PreparedSystemPrompt => {
        const sections = new Map<string, string>();
        for (const s of nonEmpty) sections.set(s.key, s.content);
        touch(cleanKey, { staticBase, frozenSystem: fullNow, sections, lastDelta: null, sameDeltaTurns: 0 });
        return { system: fullNow, delta: null, changedKeys: [] };
    };

    const existing = sessionPrefixes.get(cleanKey);
    if (!existing || existing.staticBase !== staticBase) return freeze();

    const nextMap = new Map<string, string>();
    for (const s of nonEmpty) nextMap.set(s.key, s.content);

    const changedParts: string[] = [];
    const changedKeys: string[] = [];

    for (const s of nonEmpty) {
        if (existing.sections.get(s.key) !== s.content) {
            changedKeys.push(s.key);
            changedParts.push(`<section name="${s.key}">\n${s.content}\n</section>`);
        }
    }
    for (const prevKey of existing.sections.keys()) {
        if (!nextMap.has(prevKey)) {
            changedKeys.push(prevKey);
            changedParts.push(`<section name="${prevKey}" removed="true" />`);
        }
    }

    touch(cleanKey, existing);

    if (changedParts.length === 0) {
        existing.lastDelta = null;
        existing.sameDeltaTurns = 0;
        return { system: existing.frozenSystem, delta: null, changedKeys: [] };
    }

    const delta = `<system-update>\n${changedParts.join('\n')}\n</system-update>`;
    existing.sameDeltaTurns = existing.lastDelta === delta ? existing.sameDeltaTurns + 1 : 1;
    existing.lastDelta = delta;
    if (shouldRefreeze({
        frozenChars: existing.frozenSystem.length,
        deltaChars: delta.length,
        sameDeltaTurns: existing.sameDeltaTurns,
        historyChars,
    })) return freeze();
    return {
        system: existing.frozenSystem,
        delta,
        changedKeys,
    };
}

/** The prefix key of an Agents-surface conversation. The dock keys by its own
 *  session id, so the two homes of one thread never share a frozen prefix. */
export const surfacePrefixKey = (conversationId?: string | null): string =>
    conversationId ? `surface:${conversationId}` : '';

/** Clear cached prefix state for a session (compaction, rewind, deletion): the
 *  history behind the prefix changed, so the next turn freezes a fresh one. */
export function resetStableSystemPrompt(sessionId?: string): void {
    if (!sessionId) {
        sessionPrefixes.clear();
        return;
    }
    sessionPrefixes.delete(sessionId.trim());
}

/** Inspect whether a session currently has a frozen system prefix. */
export function hasFrozenSystemPrompt(sessionId: string): boolean {
    return sessionPrefixes.has(sessionId.trim());
}
