/**
 * Links an old message, so that the trader can check what a model quotes from `session_search`. The link is `#turn=…`,
 * because other forms are removed when the text is shown. A click sends `OPEN_TURN_EVENT`, and the app opens the
 * message.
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

/** Reads such a link. `null` for anything else, so that an invented one leads nowhere. */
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
