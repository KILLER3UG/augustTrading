/**
 * contextBucketsCore — content-aware token attribution by semantic bucket
 * ported from OpenCode's `packages/core/src/session/context-usage-classify.ts`.
 *
 * Uses 3.5 chars/token for dense schemas, JSON, and tool I/O vs 4.0 chars/token
 * for prose, classifying outbound messages into clean trading-desk buckets:
 * `system`, `skills`, `memory`, `market_packets`, `tools`, `notices`, `history`.
 */

export type ContextBucketId =
    | 'system'
    | 'skills'
    | 'memory'
    | 'market_packets'
    | 'tools'
    | 'notices'
    | 'history';

export interface ContextBucketRow {
    readonly id: ContextBucketId;
    readonly label: string;
    readonly chars: number;
    readonly tokens: number;
    readonly pctOfWindow: number;
}

export interface ContextAttributionResult {
    readonly totalTokens: number;
    readonly windowTokens: number;
    readonly pctUsed: number;
    readonly buckets: readonly ContextBucketRow[];
}

const BUCKET_LABELS: Record<ContextBucketId, string> = {
    system: 'Base prompt & rules',
    skills: 'Skills',
    memory: 'Notebook & memory',
    market_packets: 'Market packets & tape',
    tools: 'Tool calls & outputs',
    notices: 'Harness notices',
    history: 'Conversation history',
};

const BUCKET_ORDER: readonly ContextBucketId[] = [
    'system',
    'skills',
    'memory',
    'market_packets',
    'tools',
    'notices',
    'history',
];

/** Content-aware token estimate (3.5 chars/tok dense I/O, 4.0 prose). */
export const estimateBucketTokens = (chars: number, dense = false): number =>
    chars > 0 ? Math.max(1, Math.round(chars / (dense ? 3.5 : 4.0))) : 0;

/** Compact human token formatter (`48.2k`, `920`). */
export const formatCompactTokens = (tokens: number): string => {
    if (!Number.isFinite(tokens) || tokens <= 0) return '0';
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k`;
    return String(Math.round(tokens));
};

const textOfContent = (content: unknown): { text: string; imageCount: number } => {
    if (typeof content === 'string') return { text: content, imageCount: 0 };
    if (!Array.isArray(content)) return { text: '', imageCount: 0 };
    let text = '';
    let imageCount = 0;
    for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === 'text' && typeof p.text === 'string') text += p.text;
        else if (p.type === 'image_url') imageCount += 1;
    }
    return { text, imageCount };
};

export interface AttributableMessage {
    readonly role: string;
    readonly content: unknown;
    readonly tool_calls?: readonly unknown[];
}

export function classifyMessageBucket(msg: AttributableMessage): { bucket: ContextBucketId; dense: boolean } {
    const { text } = textOfContent(msg.content);
    if (msg.role === 'tool') {
        if (/skill_content|skill_view|SKILL\.md/i.test(text)) return { bucket: 'skills', dense: false };
        if (/market_packet|order_book|derivatives|kline|funding|open_interest|volume_profile/i.test(text)) {
            return { bucket: 'market_packets', dense: true };
        }
        return { bucket: 'tools', dense: true };
    }
    if (msg.role === 'system') {
        if (/<skill|SKILLS INDEX/i.test(text) && !/HARNESS CONTRACT/i.test(text)) return { bucket: 'skills', dense: false };
        return { bucket: 'system', dense: false };
    }
    if (/<system-update>|\[HARNESS /i.test(text)) {
        if (/memory|notebook|profile/i.test(text)) return { bucket: 'memory', dense: false };
        return { bucket: 'notices', dense: false };
    }
    if (/\[LIVE TAPE|MARKET PACKET|HYBRID INTELLIGENCE/i.test(text)) {
        return { bucket: 'market_packets', dense: true };
    }
    if (msg.tool_calls && msg.tool_calls.length > 0) {
        return { bucket: 'tools', dense: true };
    }
    return { bucket: 'history', dense: false };
}

/** Attribute an outbound wire message list into semantic context buckets. */
export function attributeContextBuckets(
    messages: readonly AttributableMessage[],
    windowTokens: number,
): ContextAttributionResult {
    const safeWindow = Math.max(1, windowTokens);
    const acc = new Map<ContextBucketId, { chars: number; tokens: number }>();
    for (const id of BUCKET_ORDER) acc.set(id, { chars: 0, tokens: 0 });

    for (const msg of messages) {
        const { text, imageCount } = textOfContent(msg.content);
        const toolCallChars = Array.isArray(msg.tool_calls) ? JSON.stringify(msg.tool_calls).length : 0;
        const { bucket, dense } = classifyMessageBucket(msg);
        const entry = acc.get(bucket)!;
        const chars = text.length + toolCallChars;
        entry.chars += chars;
        entry.tokens += estimateBucketTokens(chars, dense) + imageCount * 1_500;
    }

    let totalTokens = 0;
    const buckets: ContextBucketRow[] = [];
    for (const id of BUCKET_ORDER) {
        const row = acc.get(id)!;
        totalTokens += row.tokens;
        if (row.tokens > 0) {
            buckets.push({
                id,
                label: BUCKET_LABELS[id],
                chars: row.chars,
                tokens: row.tokens,
                pctOfWindow: Math.round((row.tokens / safeWindow) * 1000) / 10,
            });
        }
    }

    return {
        totalTokens,
        windowTokens: safeWindow,
        pctUsed: Math.min(100, Math.round((totalTokens / safeWindow) * 100)),
        buckets,
    };
}
