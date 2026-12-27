/**
 * Messages between bots: the rules, without the running itself (hooks/useBotMailbox.ts).
 * - The receiver must exist. The app adds the sender's name; what the model writes there doesn't count.
 * - A busy bot's messages wait. One that waited too long is refused.
 * - The rules are only given to bots, never to a debate or a review.
 * - A chain of messages has a limit, so two bots can't go on forever.
 * Messages are normal entries in the chat, and each bot's thread is picked from them.
 */

import type { AgentBot } from './agentRoster';
import type { Message } from '../../types';
import { MessageRole } from '../../types/enums';
import { lessonTokenInstruction } from '../../utils/lessonToken';

/** An envelope this old is refused at drain time. */
export const DM_ENVELOPE_TTL_MS = 15 * 60_000;
/** After this many hops a message is only shown and starts no turn. */
const DM_MAX_HOPS = 3;
/** At most this many receivers per answer. The prompt asks for it, and the code enforces it. */
export const DM_MAX_FANOUT = 2;
/** Global anti-storm budget: DM turns per rolling window. */
export const DM_RATE_LIMIT = 12;
export const DM_RATE_WINDOW_MS = 60_000;

interface DMMark {
    /** Raw handle as the model typed it (without @). */
    handle: string;
    text: string;
    /** What the teammate must respect (budget, timeframe, do-not-do). */
    constraints?: string;
    /** What the sender wants back (a level, a number, a yes/no). */
    expecting?: string;
}

/** The short name for mentions: small letters and digits only. */
export const botHandle = (name: string): string =>
    name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Finds a bot by its short name, its full name or its title. */
export const resolveRosterHandle = (bots: AgentBot[], handle: string): AgentBot | null => {
    const needle = handle.toLowerCase().replace(/^@/, '').trim();
    if (!needle) return null;
    const collapsed = needle.replace(/[\s_-]+/g, '');
    return bots.find(b =>
        botHandle(b.name) === needle
        || botHandle(b.name) === collapsed
        || (b.title ? botHandle(b.title) === collapsed : false),
    ) ?? null;
};

/**
 * Finds `[[dm:@name]] text` in an answer and returns the text without these marks, and the messages in order.
 * `[[constraints:…]]` and `[[expecting:…]]` after a message belong to it; without a message before them they are
 * dropped.
 */
export const parseDmMarkers = (raw: string): { clean: string; marks: DMMark[] } => {
    const marks: DMMark[] = [];
    // A message ends at the next mark or at the end of its line. Text after that stays in the answer.
    const re = /\[\[dm:@([^\]\s]+)\]\][ \t]*([^\n]*?)(?=\[\[dm:@|\n|$)|\[\[(constraints|expecting):[ \t]*([^\]\n]*)\]\]/g;
    const clean = raw.replace(re, (_all, handle: string | undefined, text: string | undefined, field: string | undefined, fieldValue: string | undefined) => {
        if (field) {
            const last = marks[marks.length - 1];
            const value = (fieldValue ?? '').trim();
            if (last && value) {
                if (field === 'constraints') {
                    last.constraints = [last.constraints, value].filter(Boolean).join(' ');
                } else {
                    last.expecting = [last.expecting, value].filter(Boolean).join(' ');
                }
            }
            return '';
        }
        const trimmed = (text ?? '').trim();
        if (trimmed && handle) marks.push({ handle, text: trimmed });
        return '';
    }).trimEnd();
    return { clean, marks };
};

/** The sender-attribution prefix, applied by the harness (never the model). */
export const dmEnvelopeText = (
    fromName: string,
    envelope: Pick<DMEnvelope, 'text' | 'constraints' | 'expecting'>,
): string => {
    const lines = [`📩 ${fromName} (teammate DM): ${envelope.text}`];
    if (envelope.constraints?.trim()) lines.push(`Constraints: ${envelope.constraints.trim()}`);
    if (envelope.expecting?.trim()) lines.push(`Wanted back: ${envelope.expecting.trim()}`);
    return lines.join('\n');
};

/** Tells the sender that there is an answer. */
export const dmReplyNoticeText = (targetName: string, reply: string): string =>
    `↩ ${targetName} replied to your DM: ${reply}`;

/**
 * The part of the prompt about messages, with a list of the other bots. The same bots always give the same text, so
 * that the provider's cache works.
 */
const buildTeammateProtocolSection = (bots: AgentBot[], me: AgentBot): string => {
    const teammates = bots.filter(b => b.id !== me.id);
    const lines = teammates.map(b => {
        const role = [b.title, b.description].filter(Boolean).join(' — ');
        return `- @${botHandle(b.name)}${role ? ` — ${role}` : ''}`;
    });
    return [
        '## Messaging teammates',
        `You share this app with other analyst bots. To hand work to one of them, end your reply with a DM marker on its own line:`,
        `[[dm:@handle]] your message to them`,
        `Right after a marker you may add ONE line each of:`,
        `[[constraints:…]] what the teammate must respect (budget, timeframe, do-not-do)`,
        `[[expecting:…]] what you want back (a level, a number, a yes/no)`,
        rulesFor(me, lines.join('\n')),
    ].join('\n');
};

const rulesFor = (me: AgentBot, rosterLines: string): string => [
    'Rules:',
    `- You are @${botHandle(me.name)}. Teammates currently reachable:`,
    rosterLines || '- (none — you are the only bot; do not emit DM markers)',
    '- DMs are fire-and-forget like texting: emit the marker, finish your reply, and the answer arrives later in YOUR thread as a "replied to your DM" notice. Never invent or predict a teammate\'s answer.',
    '- Only DM for work you genuinely need from them (a second opinion, a risk check, data you cannot compute). One DM per teammate per reply, at most two teammates — a reply may hand work to at most two.',
    '- Say what you want back ([[expecting:…]]); a handoff without an expected answer tends to come back as prose nobody asked for.',
    '- If a teammate DMs YOU, answer it in your reply; add your own [[dm:@…]] marker only if the chain truly needs another hop.',
    `- ${lessonTokenInstruction}`,
].join('\n');

/** A bot's system prompt: its character, its notes and the rules for messages. */
export const buildBotSystemPrompt = (
    bot: AgentBot,
    opts: { persona?: string | null; notes?: string | null; teammates: AgentBot[] },
): string => {
    const parts: string[] = [];
    parts.push(
        opts.persona?.trim()
            || `You are ${bot.name}${bot.title ? `, ${bot.title}` : ''}. ${bot.description ?? ''}`.trim(),
    );
    if (opts.notes?.trim()) parts.push(`## Your private notes\n${opts.notes.trim()}`);
    parts.push(buildTeammateProtocolSection(opts.teammates, bot));
    return parts.join('\n\n');
};

// The queue

export interface DMEnvelope {
    id: string;
    fromBotId: string;
    toBotId: string;
    text: string;
    constraints?: string;
    expecting?: string;
    hop: number;
    queuedAt: number;
}

type RefuseReason = 'unknown_target' | 'self_dm' | 'no_provider' | 'expired' | 'rate_limited' | 'hop_cap' | 'fanout_cap' | 'malformed';

export const refuseText = (reason: RefuseReason, handle: string): string => {
    switch (reason) {
        case 'unknown_target': return `(undeliverable: @${handle} is not on the roster)`;
        case 'self_dm': return `(undeliverable: @${handle} is you — no self-DMs)`;
        case 'no_provider': return `(undeliverable: @${handle}'s provider is not configured)`;
        case 'expired': return `(undeliverable: the DM to @${handle} sat queued past its TTL and expired)`;
        case 'rate_limited': return `(undeliverable: DM budget exhausted for this minute)`;
        case 'hop_cap': return `(held: @${handle} — the DM chain reached its hop cap; answer without pinging back)`;
        case 'fanout_cap': return `(held: @${handle} — one reply can hand work to at most ${DM_MAX_FANOUT} teammates; ask the rest next reply)`;
        case 'malformed': return `(undeliverable: the DM to @${handle} was empty)`;
    }
};

/** Ready = enabled + key + the bot's exact model on the list. */
const botIsReachable = (
    bot: AgentBot,
    isReady: (providerId: string, modelId: string) => boolean,
): boolean => isReady(bot.providerId, bot.modelId);

/** May this message be sent? A refusal becomes a visible note. */
export const validateDM = (
    bots: AgentBot[],
    from: AgentBot,
    handle: string,
    text: string,
    hop: number,
    isReady: (providerId: string, modelId: string) => boolean,
    fields?: { constraints?: string; expecting?: string },
): { ok: true; envelope: DMEnvelope } | { ok: false; reason: RefuseReason } => {
    const target = resolveRosterHandle(bots, handle);
    if (!target) return { ok: false, reason: 'unknown_target' };
    if (target.id === from.id) return { ok: false, reason: 'self_dm' };
    if (!botIsReachable(target, isReady)) return { ok: false, reason: 'no_provider' };
    if (hop >= DM_MAX_HOPS) return { ok: false, reason: 'hop_cap' };
    if (!text.trim()) return { ok: false, reason: 'malformed' };
    return {
        ok: true,
        envelope: {
            id: `dm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            fromBotId: from.id,
            toBotId: target.id,
            text: text.trim(),
            constraints: fields?.constraints?.trim() || undefined,
            expecting: fields?.expecting?.trim() || undefined,
            hop,
            queuedAt: Date.now(),
        },
    };
};

/**
 * The message as an entry in the receiver's thread. The model reads the full text; `dmEnvelope` has the parts for the
 * display.
 */
export const dmMessageRow = (
    text: string,
    id: string,
    envelope?: { fromName: string; task: string; constraints?: string; expecting?: string },
): Message => ({
    id,
    role: MessageRole.USER,
    text,
    createdAt: new Date().toISOString(),
    dmFrom: true,
    dmEnvelope: envelope,
});

/** A note in a bot's thread. `botId` decides whose thread, since two bots can use the same model. */
export const dmNoticeRow = (
    text: string, providerId: string, modelId: string, id: string, botId?: string,
): Message => ({
    id,
    role: MessageRole.SYSTEM,
    text,
    createdAt: new Date().toISOString(),
    modelsUsed: { [providerId]: modelId },
    ...(botId ? { botId } : {}),
    dmNotice: true,
});
