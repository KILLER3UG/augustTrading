/**
 * activeConversationCore — the one rule that decides which conversation is
 * active at boot.
 *
 * TWO POINTERS, ONE MEANING. The durable owner is
 * `profile.lastActiveConversationId`, saved with the profile. The dock also
 * keeps `trade_chat_active_v1_<user>`: the id of the SESSION it last showed.
 * A session can be bound to a conversation, so that key is a legacy CACHE of
 * the same answer, not a second source of truth. Both used to be read
 * independently, so a stale session pointer could open one thread while the
 * profile opened another and the two writers kept flipping the app.
 *
 * The profile pointer wins whenever it names a conversation that still
 * exists. The legacy session is consulted ONLY when it does not (a cold
 * migration from an old backup, or a deleted thread), and its binding is
 * adopted once, after which the profile pointer is written again.
 *
 * Pure: the caller reads storage and persists the answer.
 */
export interface ActivePointerInputs {
    profilePointer?: string | null;
    legacySessionId?: string | null;
    /** dock session id -> the conversation it is bound to */
    sessionBindings?: Readonly<Record<string, string | undefined>>;
    knownConversationIds: readonly string[];
}

export interface ActivePointerResolution {
    conversationId: string | null;
    /** The legacy session's binding was adopted: persist it as the profile
     *  pointer so the migration happens exactly once. */
    adoptedLegacy: boolean;
}

export const resolveActiveConversationPointer = (input: ActivePointerInputs): ActivePointerResolution => {
    const known = new Set(input.knownConversationIds.filter(Boolean));
    if (input.profilePointer && known.has(input.profilePointer)) {
        return { conversationId: input.profilePointer, adoptedLegacy: false };
    }
    const legacy = input.legacySessionId ? input.sessionBindings?.[input.legacySessionId] : undefined;
    if (legacy && known.has(legacy)) {
        return { conversationId: legacy, adoptedLegacy: true };
    }
    return { conversationId: null, adoptedLegacy: false };
};
