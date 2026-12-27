/**
 * Which conversation opens at start. `profile.lastActiveConversationId` decides. Only if that conversation is gone, the
 * last session of the dock (`trade_chat_active_v1_<user>`) is asked. The caller reads and stores.
 */
interface ActivePointerInputs {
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
