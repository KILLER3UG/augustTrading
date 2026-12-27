/**
 * Keeps the system prompt exactly the same within a session, so that the provider can use its cache. What has changed
 * since goes into a small `<system-update>` message. It is always compared with the kept prompt, not with the last
 * update, because updates aren't part of the history. A failed turn therefore needs no clean-up.
 */

export interface SystemSection {
    readonly key: string;
    readonly content: string;
}

interface SessionPrefixState {
    /** The fixed instructions. If they change (mode, version, risk rules), a new prompt is made. */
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
    /** For how many turns the same update was needed, this one included. */
    readonly sameDeltaTurns: number;
    /** The length of the history. A new prompt makes the provider read that again too. 0 when unknown. */
    readonly historyChars?: number;
}

/** An update must be the same for this many turns before a new prompt is worth it. */
const MIN_SAME_DELTA_TURNS = 3;

/**
 * Is a new prompt cheaper than repeating the update? Yes, once the updates so far have cost as much as one full read of
 * prompt and history. That is never more than about twice the best possible. Counted in characters.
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
 * Returns the system prompt for a session.
 * - First turn, or new fixed instructions: a new prompt with everything.
 * - Later: the same prompt again, plus an update with only the parts that changed, or `null`.
 * The update is repeated each turn until a new prompt is cheaper (`shouldRefreeze`).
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

/** The key for a conversation of the Chat page. The dock uses its session's id, so they never share a prompt. */
export const surfacePrefixKey = (conversationId?: string | null): string =>
    conversationId ? `surface:${conversationId}` : '';

/** Forgets the prompt of a session after its history changed (shortened, taken back or deleted). */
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
