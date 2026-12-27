/**
 * Several models answering one question together, up to PANEL_MAX_MODELS. They speak one after another and see what was
 * said before. With @name one calls another, with (pass) it says nothing, and the last one sums up.
 */

import { PANEL_MAX_MODELS, type ChatSession } from './chatSessions';
import { isPassReply } from '../agents/groupRounds';
import { escapeRegExp } from '../../utils/escapeRegExp';

interface PanelSeat {
    /** Stable key: `bot:<botId>` for an agent seat, else `${providerId}:${modelId}`. */
    id: string;
    /** Seat label in the transcript — the agent's name, or the model's. */
    name: string;
    providerId: string;
    modelId: string;
    /** Set when this member is one of the trader's bots. It then has its own character and notes. */
    botId?: string;
}

interface PanelTurn {
    seatId: string;
    text: string;
    /** True for the synthesizer's closing turn. */
    synthesis?: boolean;
}

/** The key of a member: the bot's id, or provider and model. */
export const panelSeatKey = (m: { providerId: string; modelId: string; botId?: string }): string =>
    m.botId ? `bot:${m.botId}` : `${m.providerId}:${m.modelId}`;

/** The members of a stored session, each once and not too many. */
export const panelSeats = (
    session: Pick<ChatSession, 'panelModels'>,
    labelFor: (modelId: string) => string,
    botNameFor?: (botId: string) => string | undefined,
): PanelSeat[] => {
    const out: PanelSeat[] = [];
    const seen = new Set<string>();
    for (const raw of (session.panelModels ?? []).slice(0, PANEL_MAX_MODELS)) {
        const botName = raw.botId ? botNameFor?.(raw.botId) : undefined;
        // The bot was deleted: the model stays and answers under its own name.
        const m = botName ? raw : { providerId: raw.providerId, modelId: raw.modelId };
        const key = panelSeatKey(m);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            id: key,
            name: botName ?? labelFor(m.modelId),
            providerId: m.providerId,
            modelId: m.modelId,
            ...(botName ? { botId: m.botId } : {}),
        });
    }
    return out;
};

/**
 * Who is next. `spoken` has everyone who had a turn, also a pass, so the round always ends. Someone who was called by
 * name goes first.
 */
export const planPanelTurn = (seats: PanelSeat[], spoken: string[], pull: string[] = []): { seat: PanelSeat | null; isSynthesis: boolean } => {
    const open = seats.filter(s => !spoken.includes(s.id));
    if (open.length > 0) {
        const pulled = pull.map(id => open.find(s => s.id === id)).find(Boolean);
        return { seat: pulled ?? open[0], isSynthesis: false };
    }
    const last = seats[seats.length - 1];
    // Everyone has spoken: the last one sums up. With a single member there is nothing to sum up.
    if (last && seats.length >= 2 && spoken.length === seats.length) return { seat: last, isSynthesis: true };
    // The synthesis already happened (or nothing to synthesize) — settled.
    return { seat: null, isSynthesis: false };
};

/** What was said so far, with names, for the next one. */
export const formatRoomTranscript = (turns: PanelTurn[], nameFor: (seatId: string) => string): string => {
    if (turns.length === 0) return '';
    const lines = turns.map(t => `${nameFor(t.seatId)}: ${t.text}`);
    return ['The panel has spoken so far (other models, same chart, same request):', ...lines].join('\n\n');
};

/** Who is called with @name in an answer, in this order, without the speaker. */
export const parsePanelMentions = (text: string, seats: PanelSeat[], selfId: string): string[] => {
    if (!text.includes('@')) return [];
    const hits: Array<{ at: number; id: string }> = [];
    for (const s of seats) {
        if (s.id === selfId || !s.name) continue;
        const escaped = escapeRegExp(s.name);
        const re = new RegExp(`@${escaped}(?![\\p{L}\\p{N}])`, 'giu');
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) hits.push({ at: m.index, id: s.id });
    }
    const out: string[] = [];
    for (const h of hits.sort((a, b) => a.at - b.at)) {
        if (!out.includes(h.id)) out.push(h.id);
    }
    return out;
};

/** Could this still become a "(pass)"? Until that is clear, nothing is shown. */
export const panelCouldStillBePass = (accumulated: string): boolean =>
    isPassReply(accumulated) || '(pass)'.startsWith(accumulated.trim().toLowerCase());
