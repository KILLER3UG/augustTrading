/**
 * Searches the earlier chats of the desk (`session_search`), for questions such as "what did we say about ETH last
 * week". Finds words and phrases, without a model, and returns the exact text within a fixed length.
 * infrastructure/sessionSearch.ts searches the conversations of the Chat page.
 */

import { loadSessions, type ChatSession, type StoredChatEntry } from './chatSessions';
import { searchChatHistory } from '../infrastructure/sessionSearch';
import { turnCitationHref } from '../../utils/turnCitation';
import { expandSearchTerms, scoreWeightedTerms, type WeightedTerm } from '../../utils/searchSynonyms';

export interface SessionSearchParams {
    query: string;
    limit?: number;
    /** Filter to one instrument (session-bound symbol or text match). */
    symbol?: string;
    /** Search one session only. */
    session_id?: string;
    /** Neighboring turns to include before/after each hit (0–3, default 1). */
    window?: number;
}

export interface SessionSearchHit {
    sessionId: string;
    title: string;
    /** ISO timestamp of the MATCHED turn. */
    at: string;
    symbol?: string;
    role: 'user' | 'ai';
    /** Verbatim text around the first match — never paraphrased. */
    excerpt: string;
    score: number;
    /** The id of the turn; a citation leads there. Missing only on very old rows. */
    turnId?: string;
    /** True when the turn matched ONLY through a synonym (utils/searchSynonyms). */
    viaSynonym?: boolean;
    /** Neighboring turns (trimmed), oldest first. */
    before: string[];
    after: string[];
}

export interface SessionSearchResult {
    hits: SessionSearchHit[];
    /** How many sessions/entries were scanned — the honest "searched N". */
    scannedSessions: number;
    scannedEntries: number;
}

const STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'was', 'for', 'on', 'it', 'at', 'as', 'with', 'what', 'how']);

const tokenize = (query: string): string[] =>
    (query || '').toLowerCase().split(/[^a-z0-9%$.]+/).filter(t => t.length >= 3 && !STOP_WORDS.has(t));

export const SESSION_SEARCH_EXCERPT_CHARS = 320;
const NEIGHBOR_CHARS = 200;
export const SESSION_SEARCH_MAX_LIMIT = 20;
export const SESSION_SEARCH_MAX_WINDOW = 3;
const SESSION_SEARCH_DEFAULT_LIMIT = 5;

/** The original text around the first match. */
export const verbatimExcerpt = (text: string, lowerTerm: string, max = SESSION_SEARCH_EXCERPT_CHARS): string => {
    if (text.length <= max) return text;
    const idx = text.toLowerCase().indexOf(lowerTerm);
    if (idx < 0) return `${text.slice(0, max).trimEnd()}…`;
    const room = Math.floor((max - 2) / 2);
    const start = Math.max(0, idx - room);
    const end = Math.min(text.length, idx + lowerTerm.length + room);
    const head = start > 0 ? `…${text.slice(start, end).trimStart()}` : text.slice(0, end);
    return `${head}${end < text.length ? '…' : ''}`;
};

const entryText = (e: StoredChatEntry): string => {
    if (typeof e.text === 'string' && e.text.trim()) return e.text;
    // A notice/error row still carries words worth finding, but never an image.
    return e.error ?? '';
};

const trimNeighbor = (text: string): string => {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > NEIGHBOR_CHARS ? `${t.slice(0, NEIGHBOR_CHARS).trimEnd()}…` : t;
};

/**
 * Rates an entry: the whole phrase counts most, then how often the words appear. Newer entries and the trader's own
 * words count as in the other search.
 */
export const scoreEntry = (
    text: string,
    terms: ReadonlyArray<string | WeightedTerm>,
    phrase: string,
    role: string,
    updatedAtMs: number,
    nowMs: number,
): number => scoreEntryDetail(text, terms, phrase, role, updatedAtMs, nowMs).score;

/** The same, and whether only a synonym matched. */
const scoreEntryDetail = (
    text: string,
    terms: ReadonlyArray<string | WeightedTerm>,
    phrase: string,
    role: string,
    updatedAtMs: number,
    nowMs: number,
): { score: number; viaSynonymOnly: boolean } => {
    const lower = text.toLowerCase();
    const weighted: WeightedTerm[] = terms.map(t => (typeof t === 'string' ? { term: t, weight: 1, synonym: false } : t));
    let score = 0;
    const phraseHit = phrase.length >= 6 && lower.includes(phrase);
    if (phraseHit) score += 6;
    const termScore = scoreWeightedTerms(lower, weighted);
    score += termScore.score;
    if (score === 0) return { score: 0, viaSynonymOnly: false };
    const viaSynonymOnly = !phraseHit && termScore.exactScore === 0;
    const roleWeight = role === 'user' ? 0.6 : 1;
    const ageDays = Math.max(0, (nowMs - updatedAtMs) / 86_400_000);
    const recency = Math.exp(-ageDays / 60);
    return { score: score * roleWeight * (1 + recency), viaSynonymOnly };
};

/** Searches the stored chats. */
export const searchChatSessionsForTool = (
    params: SessionSearchParams,
    nowMs = Date.now(),
): SessionSearchResult => {
    const query = (params?.query ?? '').trim();
    const sessions = loadSessions();
    const scannedSessions = sessions.length;
    if (!query) return { hits: [], scannedSessions, scannedEntries: 0 };
    const typed = tokenize(query);
    if (typed.length === 0) return { hits: [], scannedSessions, scannedEntries: 0 };
    const terms = expandSearchTerms(typed);
    const phrase = query.toLowerCase().replace(/\s+/g, ' ').trim();
    const limit = Math.max(1, Math.min(SESSION_SEARCH_MAX_LIMIT, Math.floor(Number(params.limit) || SESSION_SEARCH_DEFAULT_LIMIT)));
    const window = Math.max(0, Math.min(SESSION_SEARCH_MAX_WINDOW, Math.floor(Number(params.window ?? 1))));
    const symbolWanted = params.symbol?.trim().toUpperCase() || '';
    const sessionIdWanted = params.session_id?.trim() || '';

    let scannedEntries = 0;
    // Keeps only the best `limit` hits while searching, in the order of the final list.
    const betterHit = (a: SessionSearchHit, b: SessionSearchHit): boolean =>
        a.score > b.score || (a.score === b.score && a.at > b.at);
    const hits: SessionSearchHit[] = [];
    for (const session of sessions) {
        if (sessionIdWanted && session.id !== sessionIdWanted) continue;
        const sessionSymbol = (session.symbol ?? '').toUpperCase();
        const entries = session.entries ?? [];
        scannedEntries += entries.length;
        for (const [index, entry] of entries.entries()) {
            const text = entryText(entry);
            if (!text) continue;
            if (symbolWanted
                && sessionSymbol !== symbolWanted
                && !text.toUpperCase().includes(symbolWanted)) continue;
            const { score, viaSynonymOnly } = scoreEntryDetail(text, terms, phrase, entry.role, session.updatedAt, nowMs);
            if (score <= 0) continue;
            const lowerText = text.toLowerCase();
            const matched = terms.find(t => lowerText.includes(t.term))?.term ?? terms[0].term;
            const before = entries.slice(Math.max(0, index - window), index)
                .map(e => trimNeighbor(entryText(e))).filter(Boolean);
            const after = entries.slice(index + 1, index + 1 + window)
                .map(e => trimNeighbor(entryText(e))).filter(Boolean);
            const at = entry.at ? new Date(entry.at).toISOString() : new Date(session.updatedAt).toISOString();
            const hit: SessionSearchHit = {
                sessionId: session.id,
                title: session.title || 'Untitled chat',
                at,
                symbol: sessionSymbol || undefined,
                role: entry.role,
                excerpt: verbatimExcerpt(text, matched),
                score: Math.round(score * 100) / 100,
                ...(entry.id ? { turnId: entry.id } : {}),
                ...(viaSynonymOnly ? { viaSynonym: true } : {}),
                before,
                after,
            };
            if (hits.length < limit) {
                hits.push(hit);
            } else {
                let worst = 0;
                for (let i = 1; i < hits.length; i += 1) {
                    if (!betterHit(hits[i], hits[worst])) worst = i;
                }
                if (betterHit(hit, hits[worst])) hits[worst] = hit;
            }
        }
    }
    hits.sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : -1));
    return { hits: hits.slice(0, limit), scannedSessions, scannedEntries };
};

/** The result as text. It only contains whole hits and says how many didn't fit. */
export const formatSessionSearchDigest = (result: SessionSearchResult, budgetChars = 3000): string => {
    if (result.hits.length === 0) {
        return `No matching turns in ${result.scannedSessions} stored chat session(s) (${result.scannedEntries} turns scanned).`;
    }
    const header = `${result.hits.length} match(es) across ${result.scannedSessions} session(s), ${result.scannedEntries} turns scanned — verbatim excerpts:`;
    const lines: string[] = [header];
    let used = header.length;
    let shown = 0;
    for (const hit of result.hits) {
        const block = [
            `[${shown + 1}] ${hit.title}${hit.symbol ? ` · ${hit.symbol}` : ''} · ${hit.at} · ${hit.role} · score ${hit.score}`,
            hit.excerpt,
            ...(hit.before.length ? [`before: ${hit.before.join(' | ')}`] : []),
            ...(hit.after.length ? [`after: ${hit.after.join(' | ')}`] : []),
        ].map(l => `- ${l}`).join('\n');
        if (used + block.length > budgetChars) {
            lines.push(`(${result.hits.length - shown} more match(es) withheld — raise the limit or narrow the query.)`);
            break;
        }
        lines.push(block);
        used += block.length + 1;
        shown += 1;
    }
    return lines.join('\n');
};

/** Session ids are opaque; the transcript tool may need the row back. */
export const sessionById = (id: string): ChatSession | null =>
    loadSessions().find(s => s.id === id) ?? null;

// Chat and desk together

/** Where a hit is from, so that the model knows where to look for more. */
export type SessionSurface = 'chat' | 'desk';

export interface UnifiedSessionSearchHit extends SessionSearchHit {
    surface: SessionSurface;
}

export interface UnifiedSessionSearchResult {
    hits: UnifiedSessionSearchHit[];
    scannedSessions: number;
    scannedEntries: number;
    /** How many matches each place had, also those that didn't fit. */
    matchedBySurface: Record<SessionSurface, number>;
}

/**
 * Searches the desk's chats and the conversations of the Chat page. Both are rated the same way and put in one order.
 * The length is only limited when the text is made.
 */
export const searchAllSessionsForTool = async (
    params: SessionSearchParams,
    nowMs = Date.now(),
    username?: string,
): Promise<UnifiedSessionSearchResult> => {
    const query = (params?.query ?? '').trim();
    const desk = searchChatSessionsForTool(params, nowMs);
    const limit = Math.max(1, Math.min(SESSION_SEARCH_MAX_LIMIT,
        Math.floor(Number(params.limit) || SESSION_SEARCH_DEFAULT_LIMIT)));
    const chatRaw = query ? await searchChatHistory(query, username, limit) : [];
    const chat: UnifiedSessionSearchHit[] = chatRaw.map(h => ({
        sessionId: h.conversationId,
        title: h.conversationTitle,
        at: h.at,
        symbol: params.symbol?.trim().toUpperCase() || undefined,
        role: h.speaker === 'user' ? 'user' : 'ai',
        excerpt: h.excerpt,
        score: Math.round(h.score * 100) / 100,
        ...(h.messageId ? { turnId: h.messageId } : {}),
        ...(h.viaSynonym ? { viaSynonym: true } : {}),
        before: [],
        after: [],
        surface: 'chat',
    }));
    const deskHits: UnifiedSessionSearchHit[] = desk.hits.map(h => ({ ...h, surface: 'desk' }));
    const hits = [...deskHits, ...chat]
        .sort((a, b) => b.score - a.score || (a.at < b.at ? 1 : -1))
        .slice(0, limit);
    return {
        hits,
        scannedSessions: desk.scannedSessions,
        scannedEntries: desk.scannedEntries,
        matchedBySurface: { desk: deskHits.length, chat: chat.length },
    };
};

/** The result as text. Each line says where it is from, and only whole hits are shown. */
export const formatUnifiedSessionSearchDigest = (
    result: UnifiedSessionSearchResult,
    budgetChars = 3000,
): string => {
    const surfaces = result.matchedBySurface;
    const header = result.hits.length === 0
        ? `No matching turns in Chat or Desk sessions (${surfaces.chat} chat / ${surfaces.desk} desk match(es) before the cap).`
        : `${result.hits.length} match(es) — Chat ${surfaces.chat} · Desk ${surfaces.desk} — ${result.scannedSessions} desk session(s), ${result.scannedEntries} turns scanned — verbatim excerpts:`;
    if (result.hits.length === 0) return header;
    const lines: string[] = [header, 'When an answer relies on a match, paste its `cite:` link so the trader can open the original turn.'];
    let used = header.length;
    let shown = 0;
    for (const hit of result.hits) {
        const block = [
            `[${shown + 1}] (${hit.surface}) ${hit.title}${hit.symbol ? ` · ${hit.symbol}` : ''} · ${hit.at} · ${hit.role} · score ${hit.score}`,
            hit.excerpt,
            // The link the model writes when it uses this turn; the trader can open it.
            `cite: [${hit.title.replace(/[[\]]/g, '')} · ${hit.at.slice(0, 10)}](${turnCitationHref(hit.surface, hit.sessionId, hit.turnId)})`,
            ...(hit.before.length ? [`before: ${hit.before.join(' | ')}`] : []),
            ...(hit.after.length ? [`after: ${hit.after.join(' | ')}`] : []),
        ].map(l => `- ${l}`).join('\n');
        if (used + block.length > budgetChars) {
            lines.push(`(${result.hits.length - shown} more match(es) withheld — raise the limit or narrow the query.)`);
            break;
        }
        lines.push(block);
        used += block.length + 1;
        shown += 1;
    }
    return lines.join('\n');
};
