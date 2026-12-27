/**
 * Loads and saves the chart chats, per user.
 *
 * What a chat looks like is in `chatSessionTypes.ts`, and how much is kept is in `chatSessionLimits.ts`.
 */

import { jsonStoreKey, parseJson, readJsonRaw, writeJsonRaw } from '../infrastructure/jsonStore';
import { getActiveUsername } from '../../utils/activeUser';
import type { ReasoningEffort } from '../../types/provider';
import type { SessionTitleSource } from '../../types/trade';
import type { ChatSession, PanelSeatRef, SessionKind } from './chatSessionTypes';
import {
    fitToByteBudget, fitToMaxSessions, pinnedSet, sanitizeEntry, serialized, validEntry, withoutAnyImages,
    type SessionSaveNotice,
} from './chatSessionLimits';

export type { ChatSession, PanelSeatRef, ProjectedChatEntry, SessionKind, StoredChatEntry } from './chatSessionTypes';

/** Most models in one panel. */
export const PANEL_MAX_MODELS = 5;
const TITLE_MAX = 36;

export const storageKey = (): string => `trade_chat_sessions_v1_${getActiveUsername()}`;

export const createSession = (kind: SessionKind = 'solo', panelModels: PanelSeatRef[] = []): ChatSession => {
    const now = Date.now();
    return {
        id: `s-${now}-${Math.random().toString(36).slice(2, 8)}`,
        title: kind === 'panel' ? 'New panel' : 'New chat',
        titleSource: 'default',
        createdAt: now,
        updatedAt: now,
        entries: [],
        kind,
        panelModels: kind === 'panel' ? panelModels.slice(0, PANEL_MAX_MODELS) : undefined,
    };
};

/** The first question, as a one-line title. */
export const titleFromMessage = (text: string): string => {
    const line = (text.trim().split('\n')[0] || '').replace(/[#*_>`]/g, '').replace(/\s+/g, ' ').trim();
    if (!line) return 'New chat';
    return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
};

const validSession = (s: unknown): s is ChatSession => {
    const v = s as ChatSession;
    return !!v && typeof v === 'object' && typeof v.id === 'string' && Array.isArray(v.entries);
};

const validPanelModel = (m: unknown): m is PanelSeatRef => {
    const v = m as { providerId?: unknown; modelId?: unknown };
    return !!v && typeof v.providerId === 'string' && typeof v.modelId === 'string';
};

/** Old saves can hold 'coach', which is no longer a chat. */
type LegacySessionKind = SessionKind | 'coach';

const VALID_EFFORTS = new Set<ReasoningEffort>(['off', 'low', 'medium', 'high', 'max', 'auto']);

const VALID_TITLE_SOURCES = new Set<SessionTitleSource>(['default', 'message', 'model', 'user']);

const isTitleSource = (v: unknown): v is SessionTitleSource =>
    typeof v === 'string' && VALID_TITLE_SOURCES.has(v as SessionTitleSource);

/** An unknown level, perhaps from a newer version, is dropped and means 'auto'. */
const isEffort = (v: unknown): v is ReasoningEffort =>
    typeof v === 'string' && VALID_EFFORTS.has(v as ReasoningEffort);

/** The saved text, read once at startup because the readers below cannot wait for the desktop file.
 *  Undefined means not read, and localStorage is used. */
let primedRaw: string | null | undefined;
/** Whose text it is. Never serve it to another user. */
let primedFor: string | null = null;

export const primeChatSessions = async (username = getActiveUsername()): Promise<void> => {
    primedFor = username;
    primedRaw = undefined;
    try {
        const res = await readJsonRaw(jsonStoreKey<ChatSession[]>(`trade_chat_sessions_v1_${username}`));
        if (primedFor !== username) return;
        if (res.ok) primedRaw = res.value;
    } catch {
    // Leave it unread: localStorage still works, and startup must not fail here.
    }
};

/** The parsed chats, reused while the saved text is the same. One tool round can search them many
 *  times. */
interface ParsedSessionCache { raw: string; user: string; sessions: ChatSession[] }
const parsedCacheRef: { current: ParsedSessionCache | null } = { current: null };
const cachedSessions = (): ParsedSessionCache | null => parsedCacheRef.current as ParsedSessionCache | null;

/** Read the saved chats, dropping bad rows. Unreadable data gives an empty list.
 *
 *  Every session field is listed here on purpose. A new one must be added, or the next save drops it. */
export const loadSessions = (): ChatSession[] => {
    try {
        const user = getActiveUsername();
        const raw = primedFor === user && primedRaw !== undefined ? primedRaw : localStorage.getItem(storageKey());
        if (!raw) return [];
        const cached = cachedSessions();
        if (cached && cached.raw === raw && cached.user === user) return cached.sessions;
        const parsed = parseJson(raw, value => (Array.isArray(value) ? value : null), 'chat sessions');
        if (!parsed.ok) return [];
        const now = Date.now();
        const sessions: ChatSession[] = parsed.value
            .filter(validSession)
            .filter(s => (s.kind as LegacySessionKind | undefined) !== 'coach')
            .map(s => ({
                id: s.id,
                title: typeof s.title === 'string' && s.title.trim() ? s.title : 'New chat',
                titleSource: isTitleSource(s.titleSource) ? s.titleSource : undefined,
                createdAt: Number.isFinite(s.createdAt) ? s.createdAt : now,
                updatedAt: Number.isFinite(s.updatedAt) ? s.updatedAt : now,
                kind: s.kind === 'panel' || s.kind === 'group' ? s.kind : 'solo' as const,
                panelModels: Array.isArray(s.panelModels) ? s.panelModels.filter(validPanelModel).slice(0, PANEL_MAX_MODELS) : undefined,
                botId: typeof s.botId === 'string' && s.botId ? s.botId : undefined,
                groupId: typeof s.groupId === 'string' && s.groupId ? s.groupId : undefined,
                conversationId: typeof s.conversationId === 'string' && s.conversationId ? s.conversationId : undefined,
                symbol: typeof s.symbol === 'string' && s.symbol.trim() ? s.symbol.toUpperCase() : undefined,
                interval: typeof s.interval === 'string' && s.interval.trim() ? s.interval : undefined,
                effort: isEffort(s.effort) ? s.effort : undefined,
                soloModel: typeof s.soloModel === 'string' && s.soloModel ? s.soloModel : undefined,
                ...(s.memoryOff === true ? { memoryOff: true } : {}),
                entries: s.entries.filter(validEntry).map(sanitizeEntry),
            }));
        parsedCacheRef.current = { raw, user, sessions };
        return sessions;
    } catch {
        return [];
    }
};

/** Save the chats, trimming them to the limits. `pinnedIds` are session ids. Returns what a pinned chat
 *  lost, so the app can say so, or null. */
export const saveSessions = (sessions: ChatSession[], pinnedIds: readonly string[] = []): SessionSaveNotice | null => {
    const key = jsonStoreKey<ChatSession[]>(storageKey());
    const pinned = pinnedSet(pinnedIds);
    const { sessions: capped, pinsDropped } = fitToMaxSessions(sessions, pinned);
    const { sessions: trimmed, pinnedTrimmed } = fitToByteBudget(capped, pinned);
    const notice = (): SessionSaveNotice | null =>
        pinsDropped.length > 0 || pinnedTrimmed.length > 0 ? { pinsDropped, pinnedTrimmed } : null;
    // Keep the text for later reads now; the write finishes in the background.
    const payload = serialized(trimmed);
    primedRaw = payload;
    void writeJsonRaw(key, payload).then(async res => {
        if (res.ok) return;
        // The words matter more than the screenshots, so try once more without them.
        const smaller = serialized(withoutAnyImages(trimmed));
        if (smaller === payload) {
            console.error('[chatSessions] transcript NOT persisted:', res.error);
            return;
        }
        const retry = await writeJsonRaw(key, smaller);
        if (retry.ok) {
            primedRaw = smaller;
            console.warn('[chatSessions] saved without screenshots after a failed write');
        } else {
            console.error('[chatSessions] transcript NOT persisted:', retry.error);
        }
    }).catch(() => { /* the store write resolves; belt and braces */ });
    return notice();
};

