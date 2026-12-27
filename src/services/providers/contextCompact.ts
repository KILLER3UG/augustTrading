/**
 * Shortens a chat that has grown too long for the model. Every tool result stays in the request, so a turn with many
 * lookups grows quickly.
 * The oldest text goes first: tool results are shortened, then answers, then whole turns are dropped. The question and
 * the newest messages stay. A tool call and its result always go together, because providers refuse one without the
 * other. Every cut leaves a note for the model and a line for the trader.
 */

import type { ChatMessage, ContentPart } from './GenericProviderService';
import type { ProviderConfig } from '../../types/provider';
import { estimateTokens } from '../../utils/tokenEstimate';
import { clipNote, findArtifactIdIn, harnessTurn, HARNESS_TURN_MARK } from '../../utils/harnessMarks';
import {
    DEFAULT_OUTPUT_RESERVE_TOKENS,
    MIN_KEEP_MESSAGES,
    promptTokenCeiling,
    resolveContextWindow,
    type ContextWindowSource,
} from '../../utils/contextWindow';

/** The start of a result says what it is, so the model knows that it already looked it up. */
const TOOL_HEAD_KEEP_CHARS = 400;
/** An old tool result longer than this is always shortened, even when there is room. */
export const MICRO_STUB_CHARS = 2_000;
export const MICRO_HEAD_KEEP_CHARS = 700;

/** Head kept when old assistant prose is compacted. */
const ASSISTANT_HEAD_KEEP_CHARS = 600;

/** A guess, since the size of the data says nothing. Too high only shortens a chat earlier. */
const IMAGE_TOKEN_ESTIMATE = 1_500;

/** Maximum number of `image_url` parts retained across an outbound conversation
 *  history. Older chart snapshots are replaced with a compact text stub so
 *  multi-turn chart chats never accumulate 10+ base64 images. */
export const DEFAULT_MAX_HISTORY_IMAGES = 2;

export const IMAGE_PRUNE_STUB = '[Prior chart snapshot omitted to preserve context budget — call get_chart_view if needed]';

/**
 * Keep at most `maxImages` newest `image_url` content parts across `messages`
 * (walking newest-to-oldest) and replace older image parts with a compact text
 * stub. Text parts, tool calls, and message ordering stay intact.
 */
export const pruneHistoryImages = (
    messages: readonly ChatMessage[],
    maxImages = DEFAULT_MAX_HISTORY_IMAGES,
): { messages: ChatMessage[]; prunedCount: number; prunedMessageIndices: number[] } => {
    const cap = Math.max(0, Math.floor(maxImages));
    let seenImages = 0;
    let prunedCount = 0;
    const prunedIndices: number[] = [];
    const out: ChatMessage[] = new Array(messages.length);

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (!Array.isArray(msg.content)) {
            out[i] = { ...msg };
            continue;
        }
        let changedMsg = false;
        const nextParts: ContentPart[] = new Array(msg.content.length);
        for (let p = msg.content.length - 1; p >= 0; p--) {
            const part = msg.content[p];
            if (part?.type === 'image_url') {
                seenImages += 1;
                if (seenImages > cap) {
                    nextParts[p] = { type: 'text', text: IMAGE_PRUNE_STUB };
                    prunedCount += 1;
                    changedMsg = true;
                    continue;
                }
            }
            nextParts[p] = part;
        }
        if (changedMsg) prunedIndices.push(i);
        out[i] = changedMsg ? { ...msg, content: nextParts } : { ...msg };
    }
    prunedIndices.reverse();
    return { messages: out, prunedCount, prunedMessageIndices: prunedIndices };
};

/** The text of a message, flattening vision parts. */
const textOf = (content: ChatMessage['content']): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part: ContentPart) => (part?.type === 'text' ? part.text ?? '' : '')).join('\n');
};

/** The estimated tokens of a message: text, tool calls and images. Kept per message until the message changes. */
interface MessageEstimateEntry {
    content: string;
    calls: string;
    tokens: number;
}

const fingerprintContent = (content: ChatMessage['content']): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map(part => (part?.type === 'text'
        ? `t:${(part as { text?: string }).text ?? ''}`
        : part?.type === 'image_url' ? 'i' : '?')).join('\u0000');
};

const fingerprintCalls = (calls: ChatMessage['tool_calls']): string =>
    (calls ?? []).map(call => `${call.id}|${call.function?.name ?? ''}|${call.function?.arguments ?? ''}`).join('\u0000');

const messageEstimateCache = new WeakMap<ChatMessage, MessageEstimateEntry>();

const computeMessageTokens = (message: ChatMessage): number => {
    let tokens = estimateTokens(textOf(message.content));
    if (Array.isArray(message.content)) {
        tokens += message.content.filter(part => part?.type === 'image_url').length * IMAGE_TOKEN_ESTIMATE;
    }
    for (const call of message.tool_calls ?? []) {
        tokens += estimateTokens(`${call.function?.name ?? ''} ${call.function?.arguments ?? ''}`);
    }
    return tokens;
};

export const estimateMessageTokens = (message: ChatMessage): number => {
    const content = fingerprintContent(message.content);
    const calls = fingerprintCalls(message.tool_calls);
    const cached = messageEstimateCache.get(message);
    if (cached && cached.content === content && cached.calls === calls) return cached.tokens;
    const tokens = computeMessageTokens(message);
    messageEstimateCache.set(message, { content, calls, tokens });
    return tokens;
};

/** Estimated tokens of a whole outbound array. */
export const estimateMessagesTokens = (messages: readonly ChatMessage[]): number =>
    messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

/** Running totals, so that a change to one message doesn't mean counting all of them again. */
class TokenLedger {
    private readonly tokens: number[];
    private readonly prefix: number[];

    constructor(messages: readonly ChatMessage[]) {
        this.tokens = messages.map(m => estimateMessageTokens(m));
        this.prefix = new Array(this.tokens.length + 1);
        this.prefix[0] = 0;
        for (let i = 0; i < this.tokens.length; i += 1) {
            this.prefix[i + 1] = this.prefix[i] + this.tokens[i];
        }
    }

    total(): number { return this.prefix[this.prefix.length - 1] ?? 0; }

    segment(start: number, end: number): number { return this.prefix[end] - this.prefix[start]; }

    set(index: number, message: ChatMessage): void {
        const next = estimateMessageTokens(message);
        const delta = next - this.tokens[index];
        if (delta === 0) return;
        this.tokens[index] = next;
        for (let i = index + 1; i < this.prefix.length; i += 1) this.prefix[i] += delta;
    }

    remove(start: number, count: number): void {
        this.tokens.splice(start, count);
        let running = 0;
        for (let i = 0; i < this.tokens.length; i += 1) {
            this.prefix[i] = running;
            running += this.tokens[i];
        }
        this.prefix[this.tokens.length] = running;
        this.prefix.length = this.tokens.length + 1;
    }
}

/**
 * Tools whose arguments are a decision. They are kept in short form when their turn is dropped. A look at the market
 * can be repeated.
 */
export const DIGEST_DECISION_TOOLS: ReadonlySet<string> = new Set([
    'present_trade', 'emit_signal', 'decline_trade', 'watch_price', 'wake_me', 'cancel_watch',
    'mark_trade_levels', 'standing_trigger', 'background_task', 'paper_order', 'memory_add', 'memory_update',
]);
const DIGEST_LINE_CHARS = 180;
const DIGEST_MAX_LINES = 16;
const DECISION_LINE = 'You called ';

const oneLine = (text: string, max = DIGEST_LINE_CHARS): string => {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** As `key=value`, which is shorter than JSON. Numbers stay exact. */
export const compactCallArgs = (raw: string, max = 120): string => {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return oneLine(raw, max); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return oneLine(raw, max);
    const parts: string[] = [];
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v === null || v === undefined || v === '') continue;
        if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`);
        else if (typeof v === 'string') parts.push(`${k}=${oneLine(v, 40)}`);
        else if (Array.isArray(v) && v.every(x => typeof x === 'number' || typeof x === 'string')) parts.push(`${k}=${v.join('/')}`);
        else parts.push(`${k}=…`);
    }
    return oneLine(parts.join(' '), max);
};

/** Structured lines for one dropped group, in order. Pure. */
export const digestLinesFor = (messages: readonly ChatMessage[]): string[] => {
    const lines: string[] = [];
    for (const m of messages) {
        if (m.role === 'user') {
            const text = textOf(m.content);
            if (!text.trim() || text.startsWith(HARNESS_TURN_MARK)) continue;
            lines.push(`Trader: "${oneLine(text, 140)}"`);
        } else if (m.role === 'assistant') {
            const calls = (m.tool_calls ?? []) as { function?: { name?: string; arguments?: string } }[];
            for (const c of calls) {
                const name = c.function?.name ?? '';
                if (!DIGEST_DECISION_TOOLS.has(name)) continue;
                lines.push(`${DECISION_LINE}${name} ${compactCallArgs(c.function?.arguments ?? '')}`);
            }
            const prose = textOf(m.content).trim();
            if (prose && calls.length === 0) {
                const first = prose.split(/(?<=[.!?])\s/)[0] ?? prose;
                lines.push(`You answered: "${oneLine(first, 150)}"`);
            }
        }
    }
    return lines;
};

/**
 * Which lines to keep when there are too many: decisions first, newest first, then the rest. They stay in the order of
 * the chat.
 */
export const selectDigestLines = (lines: readonly string[], max = DIGEST_MAX_LINES): string[] => {
    if (lines.length <= max) return [...lines];
    const idx = lines.map((_, i) => i);
    const decisions = idx.filter(i => lines[i].startsWith(DECISION_LINE));
    const rest = idx.filter(i => !lines[i].startsWith(DECISION_LINE));
    const keptDecisions = decisions.slice(Math.max(0, decisions.length - max));
    const room = max - keptDecisions.length;
    const keptRest = room > 0 ? rest.slice(Math.max(0, rest.length - room)) : [];
    const keep = new Set([...keptDecisions, ...keptRest]);
    return idx.filter(i => keep.has(i)).map(i => lines[i]);
};

/** The harness block naming what the dropped turns decided. */
export const droppedTurnDigest = (lines: readonly string[]): string => {
    const shown = selectDigestLines(lines);
    const hidden = lines.length - shown.length;
    return harnessTurn([
        'EARLIER IN THIS CONVERSATION (older turns were dropped to fit the context window; what they decided, oldest first — re-read any level before you rely on it as current):',
        ...(hidden > 0 ? [`(${hidden} earlier item(s) not shown)`] : []),
        ...shown.map(l => `- ${l}`),
    ].join('\n'));
};

/** Prefix the digest onto the oldest message still sent that can carry it
 *  (the first user turn after the system block). Returns its index, or -1. */
const attachDigest = (out: ChatMessage[], digest: string): number => {
    const idx = out.findIndex(m => m.role === 'user');
    if (idx === -1) return -1;
    const m = out[idx];
    const content = typeof m.content === 'string'
        ? `${digest}\n\n${m.content}`
        : Array.isArray(m.content)
            ? [{ type: 'text', text: digest } as ContentPart, ...m.content]
            : digest;
    out[idx] = { ...m, content };
    return idx;
};

/** What can be dropped together, oldest first: a single message, or an answer with its tool calls and their results. */
export const turnGroups = (messages: readonly ChatMessage[]): number[][] => {
    const groups: number[][] = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === 'tool') {
            // A result without its call joins the group before it.
            const last = groups[groups.length - 1];
            if (last && messages[last[last.length - 1]].role !== 'tool') {
                last.push(i);
                continue;
            }
        }
        groups.push([i]);
        if (m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0) {
            for (let j = i + 1; j < messages.length && messages[j].role === 'tool'; j++) {
                groups[groups.length - 1].push(j);
                i = j;
            }
        }
    }
    return groups;
};

export type CompactKind = 'image-prune' | 'tool-payload' | 'assistant-text' | 'turn-drop';

export interface CompactAction {
    kind: CompactKind;
    /** Index in the array AS IT STANDS when the action is taken. Pass 3 splices
     *  as it goes, so these are not indices into the caller's input. */
    index: number;
    /** Tool name for a payload action. */
    name?: string;
    /** Characters that were kept, and that there were. */
    kept: number;
    total: number;
}

export interface CompactInput {
    messages: readonly ChatMessage[];
    /** The prompt may not exceed this. From `promptTokenCeiling`. */
    ceilingTokens: number;
    /** Tail protected from any change. Defaults to `MIN_KEEP_MESSAGES`. */
    keepAtLeast?: number;
    /** Max history images to retain during Pass 0 image pruning. Defaults to 2. */
    maxHistoryImages?: number;
    /** Carry a digest of what dropped turns decided. Default true; false only
     *  for `npm run bench:harness`, which measures the digest on vs off. */
    digest?: boolean;
}

export interface CompactResult {
    messages: ChatMessage[];
    beforeTokens: number;
    afterTokens: number;
    /** True when anything was rewritten or dropped. */
    changed: boolean;
    actions: CompactAction[];
    /** Stage-1 microcompaction: how many chars of stale bulky tool outputs
     *  were stubbed this pass (0 when none qualified), and how many outputs. */
    microCompactChars: number;
    microCompactCount: number;
    /** More than 0 means that the request can't be made to fit. The caller must tell the trader and not send it. */
    stillOver: number;
    /** One line for the transcript: what the trader lost from this request. */
    notice: string;
}

const headSlice = (text: string, keep: number): string => {
    if (text.length <= keep) return text;
    // Cut on a newline where one exists near the boundary: a payload's tail is
    // usually the next row of a table, and half a row reads like data.
    const hard = text.slice(0, keep);
    const nl = hard.lastIndexOf('\n');
    return nl > keep * 0.5 ? hard.slice(0, nl) : hard;
};

const stubFor = (label: string, text: string, keep: number): string => {
    const head = headSlice(text, keep);
    const artifactId = findArtifactIdIn(text);
    return `${head}\n${clipNote({
        source: label,
        kept: head.length,
        total: text.length,
        guidance: artifactId
            ? `this result was compacted to save context, but the full copy is still paged — call read_tool_output with id "${artifactId}"`
            : 'it was compacted to save context, not because it was empty — call the tool again if you need it',
    })}`;
};

/** Is this index inside the protected tail? */
const inTail = (index: number, length: number, keepAtLeast: number): boolean =>
    index >= length - keepAtLeast;

/**
 * Whether August wrote this message. It uses the user's role, because most providers allow no system message in the
 * middle.
 */
const isHarnessAuthoredUserTurn = (m: ChatMessage): boolean =>
    m.role === 'user' && typeof m.content === 'string' && m.content.includes(HARNESS_TURN_MARK);

/**
 * The newest message by the trader. Everything after it belongs to the current turn, and its results are still needed.
 * 0 without one.
 */
export const activeTurnStartIndex = (messages: readonly ChatMessage[]): number => {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && !isHarnessAuthoredUserTurn(messages[i])) return i;
    }
    return 0;
};

/**
 * Shortens to a number of tokens, oldest first. Messages from `protectFrom` on stay as they are. Null allows
 * everything, for when even the current turn is too long.
 */
const compactToFit = (input: CompactInput, keepAtLeast: number, protectFrom: number | null): CompactResult => {
    const beforeTokens = estimateMessagesTokens(input.messages);
    const actions: CompactAction[] = [];

    // First, older images. The newest `maxHistoryImages` stay.
    const imagePrune = pruneHistoryImages(input.messages, input.maxHistoryImages ?? DEFAULT_MAX_HISTORY_IMAGES);
    const out: ChatMessage[] = imagePrune.messages;
    if (imagePrune.prunedCount > 0) {
        for (const idx of imagePrune.prunedMessageIndices) {
            actions.push({
                kind: 'image-prune',
                index: idx,
                kept: 0,
                total: IMAGE_TOKEN_ESTIMATE,
            });
        }
    }

    // The running total is maintained incrementally from here on: every
    // rewrite calls set(), every drop calls remove(), so ceiling checks stay
    // O(1) instead of re-estimating the whole array on each pass.
    const ledger = new TokenLedger(out);

    // Next, long tool results that are old. Only the start stays, with a note on how to read the rest.
    let microCompactChars = 0;
    let microCompactCount = 0;
    for (let i = 0; i < out.length; i++) {
        if (inTail(i, out.length, keepAtLeast)) break;
        // Not in the current turn, unless there is no other way.
        if (protectFrom !== null && i >= protectFrom) break;
        const m = out[i];
        if (m.role !== 'tool') continue;
        const text = textOf(m.content);
        if (text.length <= MICRO_STUB_CHARS) continue;
        if (text.length - MICRO_HEAD_KEEP_CHARS < 400) continue;
        out[i] = { ...m, content: stubFor(m.name || 'tool result', text, MICRO_HEAD_KEEP_CHARS) };
        ledger.set(i, out[i]);
        microCompactChars += text.length - MICRO_HEAD_KEEP_CHARS;
        microCompactCount += 1;
        actions.push({ kind: 'tool-payload', index: i, ...(m.name ? { name: m.name } : {}), kept: MICRO_HEAD_KEEP_CHARS, total: text.length });
    }

    const total = (): number => ledger.total();

    // Tool results before answers, because they are longer and matter less.
    for (const pass of ['tool', 'assistant'] as const) {
        for (let i = 0; i < out.length; i++) {
            if (total() <= input.ceilingTokens) break;
            if (inTail(i, out.length, keepAtLeast)) break;
            if (protectFrom !== null && i >= protectFrom) break;
            const m = out[i];
            if (pass === 'tool' && m.role !== 'tool') continue;
            if (pass === 'assistant' && (m.role !== 'assistant' || m.tool_calls?.length)) continue;
            const text = textOf(m.content);
            if (text.length < 1_200) continue;
            const keep = pass === 'tool' ? TOOL_HEAD_KEEP_CHARS : ASSISTANT_HEAD_KEEP_CHARS;
            // It would save too little.
            if (text.length - keep < 400) continue;
            const label = pass === 'tool' ? (m.name || 'tool result') : 'earlier reply';
            out[i] = { ...m, content: stubFor(label, text, keep) };
            ledger.set(i, out[i]);
            actions.push({
                kind: pass === 'tool' ? 'tool-payload' : 'assistant-text',
                index: i,
                ...(pass === 'tool' && m.name ? { name: m.name } : {}),
                kept: keep,
                total: text.length,
            });
        }
    }

    // Last, whole groups, oldest first. The trader's last question always stays: in a turn with many tools it lies far
    // back. What the dropped groups decided is kept as a short list.
    const digestLines: string[] = [];
    const withDigest = input.digest !== false;
    const digestCost = (): number => (withDigest && digestLines.length > 0 ? estimateTokens(droppedTurnDigest(digestLines)) + 2 : 0);
    while (total() + digestCost() > input.ceilingTokens) {
        const groups = turnGroups(out);
        let lastUserIndex = -1;
        for (let i = out.length - 1; i >= 0; i--) {
            if (out[i].role === 'user') { lastUserIndex = i; break; }
        }
        const droppable = groups.find(g => {
            const first = out[g[0]];
            return first?.role !== 'system'
                && !g.includes(lastUserIndex)
                && !inTail(g[0], out.length, keepAtLeast)
                && (protectFrom === null || g[0] < protectFrom);
        });
        if (!droppable) break;
        // One group counts as one turn, so the notice names the right number.
        const droppedTokens = ledger.segment(droppable[0], droppable[0] + droppable.length);
        const droppedNames = droppable
            .map(index => out[index])
            .filter(m => m.role === 'tool' && m.name)
            .map(m => m.name as string);
        actions.push({
            kind: 'turn-drop',
            index: droppable[0],
            ...(droppedNames.length === 1 ? { name: droppedNames[0] } : {}),
            kept: 0,
            total: droppedTokens,
        });
        const dropStart = droppable[0];
        const dropCount = droppable.length;
        if (withDigest) digestLines.push(...digestLinesFor(droppable.map(index => out[index])));
        out.splice(dropStart, dropCount);
        ledger.remove(dropStart, dropCount);
    }
    if (digestLines.length > 0) {
        const at = attachDigest(out, droppedTurnDigest(digestLines));
        if (at !== -1) ledger.set(at, out[at]);
    }

    const afterTokens = total();
    const changed = afterTokens !== beforeTokens;
    const stillOver = Math.max(0, afterTokens - input.ceilingTokens);
    return {
        microCompactChars,
        microCompactCount,
        messages: out,
        beforeTokens,
        afterTokens,
        changed,
        actions,
        stillOver,
        notice: (stillOver > 0
            // The trader can act on this message, but not on the provider's error.
            ? `CONTEXT FULL: even after compaction this request is ${stillOver.toLocaleString()} estimated tokens over a ${input.ceilingTokens.toLocaleString()}-token ceiling, so the oldest of it cannot be sent at all. `
            : '') + compactNotice(actions, beforeTokens, afterTokens),
    };
}

/**
 * Shortens a chat in two steps. First everything before the current turn. Only when that isn't enough, the oldest tool
 * results of the current turn as well.
 */
interface MessageFingerprint {
    role: string;
    id: string;
    name: string;
    content: string;
    calls: string;
}

interface CompactCacheEntry {
    fps: MessageFingerprint[];
    ceiling: number;
    keep: number;
    maxImages: number;
    digest: boolean;
    result: CompactResult;
}

/** The same messages and the same limit give the same result without counting again. */
let compactResultCache = new WeakMap<ChatMessage[], CompactCacheEntry>();

const messageFingerprint = (m: ChatMessage): MessageFingerprint => ({
    role: m.role,
    id: m.tool_call_id ?? '',
    name: m.name ?? '',
    content: fingerprintContent(m.content),
    calls: fingerprintCalls(m.tool_calls),
});

const sameFingerprint = (a: MessageFingerprint, b: MessageFingerprint): boolean =>
    a.role === b.role && a.id === b.id && a.name === b.name
    && a.content === b.content && a.calls === b.calls;

/** Test seam for the result cache. */
export const resetCompactResultCache = (): void => { compactResultCache = new WeakMap(); };

export const compactMessages = (input: CompactInput): CompactResult => {
    const keepAtLeast = Math.max(MIN_KEEP_MESSAGES, input.keepAtLeast ?? 0);
    const maxImages = input.maxHistoryImages ?? DEFAULT_MAX_HISTORY_IMAGES;
    const key = input.messages as ChatMessage[];
    const fps = input.messages.map(messageFingerprint);
    const cached = compactResultCache.get(key);
    if (cached
        && cached.ceiling === input.ceilingTokens
        && cached.keep === keepAtLeast
        && cached.maxImages === maxImages
        && cached.digest === (input.digest !== false)
        && cached.fps.length === fps.length
        && fps.every((f, i) => sameFingerprint(f, cached.fps[i]))) {
        return cached.result;
    }

    const protectedRun = compactToFit(input, keepAtLeast, activeTurnStartIndex(input.messages));
    const result = protectedRun.stillOver <= 0 ? protectedRun : compactToFit(input, keepAtLeast, null);
    compactResultCache.set(key, {
        fps,
        ceiling: input.ceilingTokens,
        keep: keepAtLeast,
        maxImages,
        digest: input.digest !== false,
        result,
    });
    return result;
};

/** Compact token count for a human line: `912k`, `1.2M`, `640k`. */
const fmtTokens = (n: number): string => {
    if (n >= 1_000_000) {
        const m = Math.round(n / 100_000) / 10;
        return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
    }
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return String(n);
};

/** One quiet line for the trader, made from what was really done. */
const compactNotice = (actions: CompactAction[], before: number, after: number): string => {
    if (actions.length === 0) return '';
    const images = actions.filter(a => a.kind === 'image-prune').length;
    const payloads = actions.filter(a => a.kind === 'tool-payload').length;
    const prose = actions.filter(a => a.kind === 'assistant-text').length;
    const drops = actions.filter(a => a.kind === 'turn-drop').length;
    const parts: string[] = [];
    if (payloads) parts.push(`${payloads} old tool result${payloads === 1 ? '' : 's'}`);
    if (drops) parts.push(`${drops} older turn${drops === 1 ? '' : 's'}`);
    if (prose) parts.push(`${prose} earlier repl${prose === 1 ? 'y' : 'ies'}`);
    if (images) parts.push(`${images} older chart snapshot${images === 1 ? '' : 's'}`);
    return `Compacted ${parts.join(', ')} · ${fmtTokens(before)} → ${fmtTokens(after)} estimated tokens`;
};

/** Skill bodies the loop loaded with `skill_view` this turn, keyed by slug. */
export type LoadedSkillBodies = ReadonlyMap<string, string>;

/** Skills that the model read this turn and whose full text was cut. Shortened text counts as cut. */
export const skillsLostToCompaction = (
    messages: readonly ChatMessage[],
    bodies: LoadedSkillBodies,
): string[] => {
    if (bodies.size === 0) return [];
    const texts = messages.map(m => textOf(m.content));
    return [...bodies.entries()]
        .filter(([, body]) => body.length > 0 && !texts.some(text => text.includes(body)))
        .map(([slug]) => slug);
};

/** The model-visible line naming what compaction took. Harness-authored, so a
 *  seat can tell it from the trader's own words. */
export const skillCarryOverNotice = (slugs: readonly string[]): string =>
    harnessTurn(
        `CONTEXT COMPACTION removed the full text of skill${slugs.length === 1 ? '' : 's'} `
        + `${slugs.map(s => `"${s}"`).join(', ')} that you loaded earlier in this turn. `
        + 'Re-open each with skill_view before you rely on its details — the skills index in your instructions is a trigger line, not the procedure.',
    );

// A restoration is a SECOND copy of something the seat already paid for once:
// it buys continuity, not discovery, so it is capped per skill, in total, and
// as a share of the window (the numbers ThinkRail's carry-over settled on).
const SKILL_CARRYOVER_SKILL_TOKENS = 5_000;
const SKILL_CARRYOVER_TOTAL_TOKENS = 25_000;
const SKILL_CARRYOVER_WINDOW_SHARE = 0.1;
/** Below this there is no room for a useful procedure; the notice is the honest
 *  output rather than a 40-character stub. */
const SKILL_CARRYOVER_MIN_TOKENS = 512;
/** Only to find a cut point before the block is re-measured with the real
 *  estimator; the estimator's bias is corrected by the second check. */
const CARRYOVER_CHARS_PER_TOKEN = 4;

export interface SkillCarryOverOptions {
    /** The model's window, and what the COMPACTED request already costs, so a
     *  restoration cannot push the request back over its ceiling. */
    windowTokens: number;
    ceilingTokens: number;
    afterTokens: number;
}

export interface SkillCarryOverResult {
    messages: ChatMessage[];
    /** Slugs restored in full or in part, in the order they were written. */
    carried: string[];
    /** Slugs restored with a clip note. */
    truncated: string[];
    /** Slugs that did not fit; the notice names them. */
    skipped: string[];
}

const clipBodyForBudget = (slug: string, body: string, tokens: number): string => {
    const head = headSlice(body, Math.max(0, Math.floor(tokens * CARRYOVER_CHARS_PER_TOKEN)));
    return `${head}\n${clipNote({
        source: `skill ${slug}`,
        kept: head.length,
        total: body.length,
        guidance: `call skill_view {"skill":"${slug}"} if the missing part matters`,
    })}`;
};

/** Adds the text of those skills again, up to a limit. The one read last stands closest to the question. */
export const carryOverSkillBodies = (
    messages: readonly ChatMessage[],
    bodies: LoadedSkillBodies,
    opts: SkillCarryOverOptions,
): SkillCarryOverResult => {
    const lost = skillsLostToCompaction(messages, bodies);
    if (lost.length === 0) return { messages: [...messages], carried: [], truncated: [], skipped: [] };

    const windowBudget = Math.min(
        SKILL_CARRYOVER_TOTAL_TOKENS,
        Math.floor(Math.max(0, opts.windowTokens) * SKILL_CARRYOVER_WINDOW_SHARE),
    );
    const headroom = Math.max(0, opts.ceilingTokens - opts.afterTokens);
    const budget = Math.min(windowBudget, headroom);

    const blocks: string[] = [];
    const carried: string[] = [];
    const truncated: string[] = [];
    const skipped: string[] = [];
    let used = 0;

    for (const slug of lost) {
        const body = bodies.get(slug) ?? '';
        const remaining = budget - used;
        const perSkill = Math.min(SKILL_CARRYOVER_SKILL_TOKENS, remaining);
        if (body.length === 0 || perSkill < SKILL_CARRYOVER_MIN_TOKENS) {
            skipped.push(slug);
            continue;
        }
        let block = `### skill: ${slug}\n${body}`;
        let wasTruncated = false;
        if (block.length > perSkill * CARRYOVER_CHARS_PER_TOKEN) {
            block = `### skill: ${slug}\n${clipBodyForBudget(slug, body, perSkill)}`;
            wasTruncated = true;
        }
        if (estimateTokens(block) > perSkill) {
            // The clip note and the heading are real bytes; cut once more so the
            // per-skill promise holds under the estimator that sizes the request.
            block = `### skill: ${slug}\n${clipBodyForBudget(slug, body, Math.max(0, perSkill - 80))}`;
            wasTruncated = true;
        }
        const blockTokens = estimateTokens(block);
        if (blockTokens > remaining) {
            skipped.push(slug);
            continue;
        }
        used += blockTokens;
        blocks.push(block);
        carried.push(slug);
        if (wasTruncated) truncated.push(slug);
    }

    const preamble = harnessTurn(
        'CONTEXT COMPACTION removed the full text of skills you loaded earlier in this turn. '
        + 'They are restored below, most recently loaded last. Keep applying the ones that bear on the current work; '
        + 'if one is marked truncated, call skill_view before relying on the missing part.'
        + (skipped.length > 0
            ? ` Not restored for budget: ${skipped.map(s => `"${s}"`).join(', ')} — call skill_view for those before relying on them.`
            : ''),
    );
    const content = blocks.length > 0 ? `${preamble}\n\n${blocks.join('\n\n')}` : skillCarryOverNotice(skipped);
    return {
        messages: [...messages, { role: 'user', content }],
        carried,
        truncated,
        skipped,
    };
};

export interface WireCompactResult extends CompactResult {
    /** The window the ceiling was taken from, and which evidence supplied it. */
    windowTokens: number;
    windowSource: ContextWindowSource;
    ceilingTokens: number;
}

/**
 * Shortens a chat to what the model can take. `windowTokensOverride` is a limit that the provider just stated. It goes
 * before all others, also before the number in Settings.
 */
export const compactForWire = (
    config: ProviderConfig,
    messages: readonly ChatMessage[],
    opts?: { outputReserveTokens?: number; windowTokens?: number; keepAtLeast?: number },
): WireCompactResult => {
    const resolved = resolveContextWindow(config);
    const windowTokens = opts?.windowTokens ?? resolved.tokens;
    const ceilingTokens = promptTokenCeiling(windowTokens, opts?.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS);
    const result = compactMessages({ messages, ceilingTokens, keepAtLeast: opts?.keepAtLeast });
    return {
        ...result,
        windowTokens,
        windowSource: opts?.windowTokens !== undefined ? 'measured' : resolved.source,
        ceilingTokens,
    };
};

