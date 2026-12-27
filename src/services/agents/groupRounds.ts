/**
 * The rules of a group chat with several bots. @names in the text decide who speaks next. A bot may answer "(pass)",
 * and a round where all pass ends it. Each bot gets only what it hasn't seen yet.
 */

import type { AgentBot } from './agentRoster';
import { botHandle, resolveRosterHandle } from './botMailbox';
import { seatHasPersona, seatPersonaPrompt } from './seatPersonas';
import { lessonTokenInstruction } from '../../utils/lessonToken';

/** Max rounds per send. */
export const ROOM_ROUND_CAP = 3;
/** Max model turns per send — the storm budget. */
export const ROOM_TURN_CAP = 12;

/** The trader's name in the room. Never 'You', because that marks a bot's own lines. */
export const ROOM_HUMAN_LABEL = 'Trader';
export interface RoomEntry {
    speaker: string;
    text: string;
}

/** Silence token: replying exactly this means "nothing to add". */
const PASS_TOKEN = '(pass)';

export const isPassReply = (text: string): boolean => {
    const t = text.trim().toLowerCase();
    return t === '' || t === PASS_TOKEN;
};

/** True while the text so far could still become "(pass)". Until then nothing is shown. */
export const couldStillBePass = (accumulated: string): boolean =>
    PASS_TOKEN.startsWith(accumulated.trim().toLowerCase());

/** The bots named with @, each once, in order. @everyone is all of them. Names not in the room are ignored. */
export const parseRoomMentions = (text: string, members: AgentBot[]): AgentBot[] => {
    if (/@everyone\b/i.test(text)) return [...members];
    const out: AgentBot[] = [];
    const seen = new Set<string>();
    const re = /@([a-z0-9][a-z0-9_-]*)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const bot = resolveRosterHandle(members, m[1]);
        if (bot && !seen.has(bot.id)) {
            seen.add(bot.id);
            out.push(bot);
        }
    }
    return out;
};

/**
 * The rules of the room for the prompt. Always the same text for the same members, so that the provider's cache works.
 * Private messages are off here.
 */
const buildRoomProtocolSection = (bot: AgentBot, members: AgentBot[]): string => {
    const others = members.filter(b => b.id !== bot.id);
    const lines = others.map(b => `- @${botHandle(b.name)} (${b.name})${b.title ? ` — ${b.title}` : ''}`);
    return [
        '## Group room',
        `You are ${bot.name} (@${botHandle(bot.name)}) in a room with:`,
        lines.length ? lines.join('\n') : '- (no one else — just answer)',
        '- Speak only when you have something to add. If not, reply with exactly (pass) — silence is a valid, useful answer.',
        '- To hand work to a teammate, @mention them in your reply; they speak in the next round.',
        '- Never use [[dm:@…]] markers here — @mentions are how this room routes.',
        `- ${lessonTokenInstruction}`,
        '- Keep it short: this is a trading-room chat, not a report.',
    ].join('\n');
};

/** A bot's prompt in a room: who it is, its role and instructions, its notes, and the rules of the room. */
export const buildRoomSystemPrompt = (
    bot: AgentBot,
    opts: { persona?: string | null; notes?: string | null; members: AgentBot[] },
): string => {
    const parts: string[] = [];
    parts.push(
        opts.persona?.trim()
            || `You are ${bot.name}${bot.title ? `, ${bot.title}` : ''}. ${bot.description ?? ''}`.trim(),
    );
    if (seatHasPersona(bot)) parts.push(`## Your role\n${seatPersonaPrompt(bot)}`);
    if (opts.notes?.trim()) parts.push(`## Your private notes\n${opts.notes.trim()}`);
    parts.push(buildRoomProtocolSection(bot, opts.members));
    return parts.join('\n\n');
};

/** What a bot hasn't seen yet. Its own lines are marked "You". */
export const renderRoomTurn = (botName: string, unseen: RoomEntry[]): string => {
    const lines = unseen.map(e => `${e.speaker === botName ? 'You' : e.speaker}: ${e.text}`);
    return `Messages in the room since you last spoke:\n${lines.join('\n')}\n\nYour turn, ${botName}:`;
};
