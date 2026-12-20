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
 *    repeats every turn until the prefix is frozen again.
 */
export function prepareStableSystemPrompt(
    sessionId: string,
    staticBase: string,
    dynamicSections: readonly SystemSection[],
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

    const existing = sessionPrefixes.get(cleanKey);
    if (!existing || existing.staticBase !== staticBase) {
        const sections = new Map<string, string>();
        for (const s of nonEmpty) sections.set(s.key, s.content);
        touch(cleanKey, { staticBase, frozenSystem: fullNow, sections });
        return { system: fullNow, delta: null, changedKeys: [] };
    }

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
        return { system: existing.frozenSystem, delta: null, changedKeys: [] };
    }

    const delta = `<system-update>\n${changedParts.join('\n')}\n</system-update>`;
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
