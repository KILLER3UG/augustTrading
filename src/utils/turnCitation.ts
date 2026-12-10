/**
 * turnCitation — the link from a recalled turn back to where it was said.
 *
 * `session_search` returns verbatim excerpts, and an excerpt alone is a claim
 * the trader cannot check: "we concluded last week that…" is only as good as
 * the turn behind it. Each hit therefore carries a citation the seat pastes
 * into its answer, and the trader clicks it to open the original chat at the
 * original turn.
 *
 * The link is a FRAGMENT (`#turn=…`), not a custom scheme: react-markdown's
 * URL sanitizer keeps relative links and blanks unknown protocols, so a
 * fragment survives the renderer without loosening it. The renderer turns the
 * fragment into a button that dispatches `OPEN_TURN_EVENT`; App owns the
 * travel (open the conversation, then scroll the dock to the turn).
 *
 * Pure: no DOM except the one dispatch helper, which no-ops without `window`.
 */

export type TurnSurface = 'chat' | 'desk';

export interface TurnCitation {
    surface: TurnSurface;
    /** Chat: the App conversation id. Desk: the dock session id. */
    sessionId: string;
    /** The matched turn. Absent ⇒ open the chat without scrolling. */
    turnId?: string;
}

export const TURN_CITATION_PREFIX = '#turn=';
export const OPEN_TURN_EVENT = 'august:open-turn';

export const turnCitationHref = (surface: TurnSurface, sessionId: string, turnId?: string): string =>
    `${TURN_CITATION_PREFIX}${surface}:${encodeURIComponent(sessionId)}${turnId ? `:${encodeURIComponent(turnId)}` : ''}`;

/** Parse a citation href. Anything that is not exactly our shape is `null` —
 *  a model that invents `#turn=foo` gets an ordinary (dead) link, not a jump
 *  to some unrelated chat. */
export const parseTurnCitationHref = (href: string | null | undefined): TurnCitation | null => {
    if (typeof href !== 'string' || !href.startsWith(TURN_CITATION_PREFIX)) return null;
    const parts = href.slice(TURN_CITATION_PREFIX.length).split(':');
    if (parts.length < 2 || parts.length > 3) return null;
    const [surface, rawSession, rawTurn] = parts;
    if (surface !== 'chat' && surface !== 'desk') return null;
    try {
        const sessionId = decodeURIComponent(rawSession);
        if (!sessionId) return null;
        const turnId = rawTurn ? decodeURIComponent(rawTurn) : '';
        return { surface, sessionId, ...(turnId ? { turnId } : {}) };
    } catch {
        return null;
    }
};

export const openTurnCitation = (citation: TurnCitation): void => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent<TurnCitation>(OPEN_TURN_EVENT, { detail: citation }));
};
