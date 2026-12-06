/**
 * contextCompact — automatic compaction of the outbound message array.
 *
 * The bug this fixes: a desk turn grows its own request. Every round appends an
 * assistant tool-call message plus one `tool` reply per call, and a tool reply
 * is a market payload — an order book, a liquidation ladder, a notebook read —
 * each up to the per-result cap in `budgetToolContent`. Eight rounds of three
 * tools is twenty-four payloads inside ONE request, and nothing anywhere looked
 * at the running total. The Agents surface had the same shape from the other side:
 * `chatSurfaceTurnMessages` maps the WHOLE stored conversation onto the wire,
 * so turn thirty sends twenty-nine prior turns verbatim. When the request gets
 * too big the provider either refuses it outright or — the worse shape, because
 * it looks like a normal turn — answers with `finish_reason: length` and the
 * trader sees the "THE PROVIDER STOPPED EARLY" line and no reply.
 *
 * Compaction is therefore a budget, not a feature: `messages` comes in, a
 * token ceiling goes out, and the array is shrunk to fit BEFORE the request is
 * made.
 *
 * ## What gets shrunk, in what order
 *
 * Ordered by how little the seat loses:
 *
 *  1. **Old tool payloads** — the seat already read them, and the payload it is
 *     reasoning over now is the newest one. Kept as a head slice plus a
 *     `clipNote`, which is this app's own dialect for "the rest is MISSING, not
 *     absent" (`utils/harnessMarks.ts`); where the result was spilled to an
 *     artifact the note says so, because then the seat can page the rest back
 *     with `read_tool_output` rather than re-fetching it.
 *  2. **Old assistant prose** — same shape, same note. Reasoning summaries are
 *     the least load-bearing bytes in a tool loop.
 *  3. **Whole oldest turns, dropped** — only when 1 and 2 cannot reach the
 *     ceiling, and only as ATOMIC groups. What a dropped turn DECIDED is not
 *     dropped with it: `droppedTurnDigest` keeps a short structured line per
 *     trader question, commit/watch/trigger call and answer, prefixed (as a
 *     harness turn) onto the oldest message still sent — so a long desk session
 *     keeps its open setups, levels and armed alerts after the bytes are gone. An assistant message carrying
 *     `tool_calls` and its `tool` replies live or die together: OpenAI-compatible
 *     gateways 400 on a `tool_calls` block with no matching reply, and the
 *     failure lands as "the model did not answer" — the exact symptom this
 *     module exists to remove. `turnGroups` is the only place that decides what
 *     "together" means.
 *
 * ## What never gets touched
 *
 * The system block (it is the mandate, not the history); the trailing
 * `keepAtLeast` messages (the current question, the answer forming under it and
 * the tool results being read — collapse those and the seat answers a different
 * question); and the last user turn, always. When even that cannot fit, the
 * result says so in `stillOver` and the caller fails LOUDLY instead of silently
 * dropping the trader's own words.
 *
 * ## The estimate is an estimate
 *
 * `utils/tokenEstimate.estimateTokens` is biased high on purpose, so a compacted
 * request is a little smaller than the ceiling rather than a little bigger. Tool
 * schemas are NOT in the message array and cannot be counted here; that is what
 * `WIRE_FRAMING_SAFETY_TOKENS` in the ceiling is for.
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

/** Head kept when a tool payload is compacted. Small enough to matter on a
 *  crowded wire, big enough that the payload's own header line survives — desk
 *  results start with what they are, and that is the part the seat needs to
 *  know it already looked this up. */
const TOOL_HEAD_KEEP_CHARS = 400;
/** Stage-1 microcompaction thresholds: a tool output past the protected tail
 *  larger than this is stubbed EVERY round (zero-LLM-cost) to its head + a
 *  re-read pointer, before any ceiling math runs. */
export const MICRO_STUB_CHARS = 2_000;
export const MICRO_HEAD_KEEP_CHARS = 700;

/** Head kept when old assistant prose is compacted. */
const ASSISTANT_HEAD_KEEP_CHARS = 600;

/** A flat estimate for one image part. The app cannot compute the provider's
 *  real patch count, and a char-derived number for base64 is meaningless (it
 *  scales with ENCODING overhead, not with content). Over-estimating costs an
 *  earlier compaction; under-estimating costs a rejected request. Images ride
 *  in the trailing turn, which the keep-rule protects, so in practice this
 *  count only decides whether the COMPACTOR runs, not what it drops. */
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

/**
 * Estimated tokens one wire message costs — content, tool-call arguments and
 * images. The framing constant inside `estimateTokens` is per call, so a message
 * with three tool calls pays it three times: over-estimating again.
 *
 * Per-message estimates live in a WeakMap keyed by the message object. The
 * fingerprint is compared on every read so an in-place content mutation cannot
 * serve a stale estimate, while an unchanged transcript reuses the number
 * without walking a single codepoint.
 */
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

/**
 * Running totals with prefix sums. Compaction asks "are we under the ceiling?"
 * after every edit; recomputing the whole array each time is O(n²) on a long
 * transcript. A ledger updates one message in O(1) amortised (a delta riding
 * the prefix tail) and answers totals/segments in O(1).
 */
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

// ─── What a dropped turn decided ───────────────────────────────────────────

/** Tool calls whose arguments ARE the decision — kept, compactly, when the
 *  turn that made them is dropped. A market read is not here: it is re-readable. */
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

/** A decision call's arguments as `key=value` pairs: the levels and ids a
 *  later turn needs, without JSON's quotes and braces (the digest's token cost
 *  is measured by bench:harness, O-155). Numbers keep their full precision —
 *  a level is the fact being carried. Nested values are summarised. */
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
 * Which digest lines fit, DECISIONS FIRST. When the dropped turns produced
 * more lines than the cap, every decision call (newest first) is kept before
 * any trader quote or prose answer, and the survivors stay in conversation
 * order. `npm run bench:harness -- --only digest` measured the old newest-16
 * rule: quotes and "Done —" acknowledgements filled the cap and only ~5 turns
 * of decisions survived (O-155).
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

/**
 * Atomic drop units, oldest first.
 *
 * One group is a message that can be deleted on its own, or an assistant turn
 * with `tool_calls` PLUS every `tool` reply that follows it. `user` turns never
 * join a group: a harness continuation (`Continue. Write your reply now…`) is
 * droppable even when the tool round before it is not — the seat is told what to
 * do in its system mandate, so the pointer is the cheapest byte in the array.
 */
export const turnGroups = (messages: readonly ChatMessage[]): number[][] => {
    const groups: number[][] = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === 'tool') {
            // A tool reply with no assistant `tool_calls` above it (a text
            // protocol, or an array that started mid-turn) still belongs to the
            // group ending here — never left dangling alone.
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
    /** Bytes kept vs bytes that existed — the numbers the note tells the seat. */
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
    /**
     * Still over the ceiling AFTER doing everything possible. Non-zero means
     * the request cannot be made to fit — the caller must say so rather than
     * send it and let the provider answer with an error the trader cannot act
     * on.
     */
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

/** Is this user-role message the harness speaking (a continuation nudge, a
 *  results block, a repair instruction) rather than the trader? Harness turns
 *  ride the `user` role because most transports have no mid-conversation
 *  system role — see `utils/harnessMarks.ts`. */
const isHarnessAuthoredUserTurn = (m: ChatMessage): boolean =>
    m.role === 'user' && typeof m.content === 'string' && m.content.includes(HARNESS_TURN_MARK);

/**
 * Where the ACTIVE turn begins: the newest user message the TRADER authored.
 *
 * Everything from this index to the end of the array is the turn in flight —
 * the question being answered, the harness continuations that keep it going,
 * and every tool result the seat is reasoning over RIGHT NOW. Compaction
 * protects that span whole: the live-tested failure was the active turn's
 * freshly fetched `get_market_packet` / `get_regime` results being shortened
 * mid-turn, which sent the seat back to re-fetch what it had just been handed.
 *
 * Returns 0 when no trader turn exists (an all-harness array) — the
 * conservative reading, since then everything might be part of the work.
 */
export const activeTurnStartIndex = (messages: readonly ChatMessage[]): number => {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && !isHarnessAuthoredUserTurn(messages[i])) return i;
    }
    return 0;
};

/**
 * Fit a message array to a token ceiling, oldest-first, losing the least
 * load-bearing bytes first. See the header for the order and the guarantees.
 *
 * `protectFrom` is the index the ACTIVE turn starts at: indices at or above it
 * are left untouched this pass (null disables that protection — the emergency
 * path, where the active turn itself cannot fit).
 */
const compactToFit = (input: CompactInput, keepAtLeast: number, protectFrom: number | null): CompactResult => {
    const beforeTokens = estimateMessagesTokens(input.messages);
    const actions: CompactAction[] = [];

    // Pass 0: prune excess historical images (oldest first, keeping the newest
    // `maxHistoryImages` snapshots intact) so multi-turn vision histories never
    // bloat the wire with stale chart screenshots.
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

    // STAGE-1 MICROCOMPACTION (zero-LLM-cost, every round): a stale bulky tool
    // output PAST the protected tail is stubbed to its head slice + a re-read
    // pointer BEFORE any ceiling math — three old packet dumps would otherwise
    // ride every later round intact until they forced the destructive passes.
    // Structure is preserved (role, name, tool_call_id stay; the artifact id
    // lives in the head), and the savings are reported for the trace.
    let microCompactChars = 0;
    let microCompactCount = 0;
    for (let i = 0; i < out.length; i++) {
        if (inTail(i, out.length, keepAtLeast)) break;
        // The active turn's own results are never micro-stubbed in the normal
        // path — only the emergency pass (protectFrom = null) may touch them.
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

    // Pass 1 + 2: shrink the bodies, oldest first. `role === 'tool'` first
    // because a payload is bulkier and less load-bearing than prose.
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
            // A head slice that is NOT smaller than what is already there buys
            // nothing and costs a dangling note; skip rather than grow.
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

    // Pass 3: drop whole groups, oldest first, never into the protected tail
    // and never the last USER turn. The tail is a count of recent messages; in
    // a tool loop the question lives at the START of the array while every
    // round appends after it, so the question leaves the tail after three
    // rounds. Dropping it here would send tool results with no question — the
    // seat would answer something the trader never asked. Recompute the index
    // each pass because each splice shifts it.
    // What the dropped groups decided, oldest first; its own cost counts
    // against the ceiling so carrying it can never push the request over.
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
        // ONE action per group: a group is the unit the trader lost, and
        // counting its messages would make the notice say "3 turns dropped"
        // about one tool round.
        // Groups are contiguous index ranges (see `turnGroups`), so a prefix
        // sum answers this in O(1) instead of re-estimating every dropped msg.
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
            // The compactor did everything it is allowed to do and the request
            // STILL does not fit. Said here rather than left for the provider's
            // 400, because "the window is smaller than this conversation" is
            // something the trader can act on and a raw HTTP error is not.
            ? `CONTEXT FULL: even after compaction this request is ${stillOver.toLocaleString()} estimated tokens over a ${input.ceilingTokens.toLocaleString()}-token ceiling, so the oldest of it cannot be sent at all. `
            : '') + compactNotice(actions, beforeTokens, afterTokens),
    };
}

/**
 * Compact an outbound array, protecting the ACTIVE turn.
 *
 * Two passes, by escalation:
 *  1. **Older turns first** — everything before `activeTurnStartIndex` is
 *     fair game (micro-stub, shorten, drop); the active turn's question,
 *     continuations and tool results are untouched.
 *  2. **Emergency only** — when even the fully protected request is still over
 *     the ceiling, the active turn itself cannot fit, and its OLDEST tool
 *     results are trimmed (the tail — the newest results and the forming
 *     answer — stays protected by `keepAtLeast`). This is the last resort the
 *     live thrash bug made necessary: a single multi-tool turn that alone
 *     crosses the ceiling must still send, but it must not quietly lose the
 *     results it is about to reason over while older turns could pay instead.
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

/**
 * An unchanged transcript must not be re-scanned: the same array, the same
 * ceiling and the same message bytes return the IDENTICAL result object. The
 * fingerprint is made of cheap identity/value checks (a string content compares
 * by reference first), so even a large transcript is validated in linear time
 * without re-estimating a single token. Replacing or editing any message mints
 * a different fingerprint and rebuilds the result.
 */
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

/** Human line for the transcript. Written from the ACTIONS the compactor
 *  actually took, so it cannot claim a drop that never happened — the same rule
 *  that keeps every other harness notice a measurement.
 *
 *  Calm by design (2026-11-23): one muted sentence, no all-caps shout, no
 *  overflow — the trader needs to know what was folded away and the token
 *  span, not a warning. */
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

// ─── Skill carry-over ───────────────────────────────────────────────────────

/** Skill bodies the loop loaded with `skill_view` this turn, keyed by slug. */
export type LoadedSkillBodies = ReadonlyMap<string, string>;

/**
 * The skills whose FULL body is no longer in the outbound array.
 *
 * A `skill_view` result is a tool payload, and tool payloads are the first
 * thing compaction shortens: the seat that read the procedure before the cut
 * is left with a head slice and a clip note, or nothing at all. Exact
 * containment is the test — the body the tool returned is what the seat was
 * following, and a stub is deliberately not the body. A skill the loop never
 * read is not in the map and is never claimed.
 */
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

/**
 * Re-attach the full text of skills compaction removed, bounded.
 *
 * The body the seat read is still in the loop's own message array — compaction
 * only rewrote the outbound copy — so this is a restoration, not a re-read.
 * Order is the read order (`skill_view` moves a re-read slug to the end), so
 * the most recently loaded procedure sits closest to the current request.
 */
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

// ─── The wire-facing entry point ────────────────────────────────────────────

export interface WireCompactResult extends CompactResult {
    /** The window the ceiling was taken from, and which evidence supplied it. */
    windowTokens: number;
    windowSource: ContextWindowSource;
    ceilingTokens: number;
}

/**
 * Compact an outbound message array to what THIS provider+model can hold.
 *
 * `windowTokensOverride` is the measured-limit path: a provider that just
 * rejected the request stated its real window in the error, and that number
 * beats everything `resolveContextWindow` can say about it — including the
 * user's own override, because the request has already been refused once.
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

