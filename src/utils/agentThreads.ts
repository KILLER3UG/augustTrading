/**
 * agentThreads — per-agent 1:1 threads as a VIEW over the single flat
 * conversation array. No new storage: a provider's thread is derived
 * from the messages the provider actually participated in.
 *
 * Attribution rules:
 *  - An AI message belongs to provider P when `modelsUsed` contains
 *    exactly P as its only key — that's the single-model reply path
 *    (streamQuickResponse sets `modelsUsed: { [provider.id]: model }`).
 *    Ensemble/debate messages (multiple providers) stay in the Team
 *    thread and do not leak into every participant's 1:1.
 *  - A user message belongs to the thread of the AI reply that follows
 *    it (prompts are carried by the reply they produced). Leading user
 *    messages with no reply yet are not attributable and stay in Team.
 *  - A system message inherits the thread attribution of the message
 *    before it (it happened "during" that conversation slice).
 *
 * The roster (last-message preview + unread count) is derived from the
 * same walk, so the rail and the thread view can never disagree.
 */

import { MessageRole } from '../types/enums';
import { Message } from '../types/message';

/** Which conversation surface is open. 'team' = the main ensemble
 *  transcript (the boot surface — your last conversation); 'bot' = a
 *  named bot's 1:1; 'group' = a bot group room (also the debate room —
 *  the Team merged into groups). The learning inbox is not a thread here:
 *  the Coach is a tab on the Learning surface. */
export type ThreadSelection =
    | { kind: 'team' }
    | { kind: 'bot'; botId: string }
    | { kind: 'group'; groupId: string };

/**
 * Derive the per-agent thread slice for one provider — optionally
 * scoped to an exact model (a bot's model), so two bots on one
 * provider with different models keep separate threads. Returns the
 * messages in conversation order (a subset of the input array —
 * same object identities, so memoization downstream stays cheap).
 */
export const threadForProvider = (
    messages: Message[],
    providerId: string,
    modelId?: string,
    /** This bot's id. When supplied, a row positively stamped for ANOTHER bot
     *  is never claimed here even if the two bots share a provider and model —
     *  the stamp beats the inference, and unstamped rows fall back to it. */
    botId?: string,
): Message[] => {
    const out: Message[] = [];
    // Prompts waiting for the next AI reply that claims them.
    let pendingUser: Message[] = [];
    let pendingSystem: Message[] = [];
    /** A row stamped for a DIFFERENT bot is never ours, whatever its model
     *  looks like — two bots on one provider+model are otherwise identical to
     *  an inference, and an inference must not outrank a recorded fact. */
    const otherBot = (m: Message): boolean => !!botId && !!m.botId && m.botId !== botId;
    for (const m of messages) {
        if (m.role === MessageRole.USER) {
            pendingUser.push(m);
            continue;
        }
        if (m.role === MessageRole.SYSTEM) {
            // An attributed system row (a failed reply's error bubble) is
            // claimable: it belongs to the thread whose provider/model it
            // names, so the failure surfaces inside that thread.
            const sysKeys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
            if (sysKeys.length === 1 && sysKeys[0] === providerId
                && (!modelId || m.modelsUsed?.[sysKeys[0]] === modelId)
                && !otherBot(m)) {
                out.push(...pendingUser, ...pendingSystem, m);
                pendingUser = [];
                pendingSystem = [];
                continue;
            }
            // Unattributed system rows ride along with whatever slice is
            // open: they flush into our thread if the next AI reply is
            // ours, and drop if it belongs to another provider.
            pendingSystem.push(m);
            continue;
        }
        // AI message: single-provider replies claim the pending prompts.
        const keys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
        const model = keys.length === 1 ? m.modelsUsed?.[keys[0]] : undefined;
        const mine = keys.length === 1
            && keys[0] === providerId
            && (!modelId || model === modelId)
            && !otherBot(m);
        if (mine) {
            out.push(...pendingUser, ...pendingSystem, m);
            pendingUser = [];
            pendingSystem = [];
        } else {
            // Ensemble reply (or someone else's 1:1) — the prompts it
            // answered belong to that other thread; drop them here.
            pendingUser = [];
            pendingSystem = [];
        }
    }
    // Trailing prompts with no reply yet: attribute to no agent thread
    // (they surface in Team so the trader never loses a draft's reply).
    return out;
};

/**
 * The desk's own conversation: every row except the ones a bot POSITIVELY owns
 * — human prompts, system rows, ENSEMBLE replies (multi-key modelsUsed, the
 * debate verdict), the session chat model's Analyze answers, and any row written
 * before replies carried a producer stamp.
 *
 * AgentsView's desk pane reads this instead of the raw `messages` array: the raw
 * array would ALSO show every bot's DM (a bot reply is a single-key row), so the
 * desk pane would leak the other agents' conversations. Claiming by
 * provider+model got that leak fixed by dropping the trader's own answers
 * instead, so the claim is keyed on `botId` now — see the filter below.
 */
export const deskThread = (
    messages: Message[],
    bots: ReadonlyArray<{ id?: string; providerId: string; modelId: string }>,
): Message[] => {
    const owned = new Set(bots.map(b => b.id).filter(Boolean));
    return messages.filter(m => {
        if (m.roomId) return false; // a room row lives in its room, not the desk
        if (m.role !== MessageRole.AI) return true;
        // Only a POSITIVE claim removes a row. This is the case that used to
        // lose an answer outright: a solo Chat-AI reply from the same
        // provider+model as a roster bot read as "that bot's DM", so the desk
        // pane dropped it while the bot's thread never showed it either — the
        // row existed and rendered nowhere.
        //
        // Inference-by-model is gone from this filter on purpose. Its cost is
        // that a bot row written before `botId` existed can surface in the desk
        // pane: a fixed, historical set, and the cosmetic direction of failure.
        // The alternative was hiding the reply the trader is waiting on.
        return !m.botId || !owned.has(m.botId);
    });
};

/** A group member's claim key: provider + the bot's exact model. */
interface GroupMemberKey {
    providerId: string;
    modelId: string;
}

/**
 * Derive a group's slice, SCOPED TO THE ROOM: only rows the room runner
 * stamped with this exact `roomId` (AgentGroup.id) enter the thread. AI /
 * system rows additionally require a member match (provider+model); user
 * prompts are claimed by room identity alone — the runner stamps the prompt
 * and its replies with the same id, so a prompt can never leak into another
 * room. Unlike 1:1 threads, trailing prompts are KEPT — a just-sent prompt
 * with replies still streaming renders as an open thread ("X is thinking…").
 *
 * Room-identity scoping is what makes a RECREATED group start EMPTY: delete
 * a room and rebuild it with the same bots and the new id matches none of
 * the old rows, so the old transcript stays hidden (provider+model alone
 * would have re-claimed it).
 */
export const threadForGroup = (
    messages: Message[],
    members: GroupMemberKey[],
    roomId: string,
): Message[] => {
    const out: Message[] = [];
    let pendingUser: Message[] = [];
    const memberMatch = (m: Message): boolean => {
        const keys = m.modelsUsed ? Object.keys(m.modelsUsed) : [];
        return keys.length === 1 && members.some(
            mem => keys[0] === mem.providerId && (!mem.modelId || m.modelsUsed?.[keys[0]] === mem.modelId),
        );
    };
    for (const m of messages) {
        if (m.role === MessageRole.USER) {
            if (m.roomId === roomId) pendingUser.push(m);
            continue;
        }
        // Attributed system rows (failed replies) claim like member replies
        // so the error lands inside the group thread.
        if (m.role === MessageRole.SYSTEM) {
            if (m.roomId === roomId && memberMatch(m)) {
                out.push(...pendingUser, m);
                pendingUser = [];
            }
            continue;
        }
        if (m.roomId !== roomId) continue; // another room's row — not ours
        if (memberMatch(m)) {
            out.push(...pendingUser, m);
            pendingUser = [];
        } else {
            // A non-member row carrying this room's id consumed the prompt.
            pendingUser = [];
        }
    }
    return [...out, ...pendingUser];
};

export interface GroupThread {
    prompt: Message;
    /** Member replies in arrival order. */
    replies: Message[];
}

/** Split a group slice into threads: each user prompt opens one. */
export const splitGroupThreads = (slice: Message[]): GroupThread[] => {
    const threads: GroupThread[] = [];
    let current: GroupThread | null = null;
    for (const m of slice) {
        if (m.role === MessageRole.USER) {
            current = { prompt: m, replies: [] };
            threads.push(current);
        } else {
            if (!current) {
                // Replies before any prompt (legacy slice) — synthesize a headless thread.
                current = { prompt: m, replies: [] };
                threads.push(current);
            }
            current.replies.push(m);
        }
    }
    return threads;
};

/** Per-provider last-opened timestamps, persisted via PreferencesService. */
type AgentThreadOpenedMap = Record<string, string>;

/** Mark a thread opened now (returns the next map; caller persists). */
export const markThreadOpened = (map: AgentThreadOpenedMap, providerId: string): AgentThreadOpenedMap => ({
    ...map,
    [providerId]: new Date().toISOString(),
});

// ─── last-opened persistence (plan unread badges) ────────────────────

const openedKey = (username: string): string =>
    `agent_threads_opened_v1_${(username || 'default').trim() || 'default'}`;

/** Load the per-thread last-opened map for a user ({} when none). */
export const loadThreadOpenedMap = (username: string): AgentThreadOpenedMap => {
    try {
        const raw = localStorage.getItem(openedKey(username));
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed as AgentThreadOpenedMap : {};
    } catch {
        return {};
    }
};

export const saveThreadOpenedMap = (username: string, map: AgentThreadOpenedMap): void => {
    try {
        localStorage.setItem(openedKey(username), JSON.stringify(map));
    } catch { /* best-effort */ }
};

/** Until 1.11.3 a bot turn was saved to its conversation under a made-up id. */
type Row = { id: string; role: string; text: string };
export const isOldBotCopy = (saved: Row, e: Omit<Row, 'id'>): boolean =>
    /^db[ua]-/.test(saved.id) && (saved.role === 'user') === (e.role === 'user') && saved.text === e.text;

/** Saved ids of the rows that go. Rows that stay claim theirs first, so a
 *  question asked twice keeps its earlier copy. */
export const savedIdsOf = (saved: readonly Row[], kept: readonly Row[], gone: readonly Row[]): string[] => {
    const free = [...saved];
    const claim = (e: Row): string[] => {
        let at = free.findIndex(m => m.id === e.id);
        if (at < 0) at = free.findIndex(m => isOldBotCopy(m, e));
        return at < 0 ? [] : free.splice(at, 1).map(m => m.id);
    };
    kept.forEach(claim);
    return gone.flatMap(claim);
};
