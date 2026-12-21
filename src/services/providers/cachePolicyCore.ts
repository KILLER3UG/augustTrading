/**
 * cachePolicyCore — provider-aware automatic prompt cache breakpoint placement.
 *
 * Ported from OpenCode's cache-policy design for August's multi-round tool loops:
 *  - Anthropic (`messages` format or `anthropic/*` gateway ids): places up to 4
 *    ephemeral breakpoints across (1) the last tool definition, (2) the first
 *    and last distinct system blocks, and (3) the trailing conversation message.
 *  - Alibaba Qwen (`qwen/*`, `alibaba/qwen*`): ignores tool-level breakpoints,
 *    so marks system + conversation tail only.
 *  - Google Gemini (`google` format or `gemini*` / `google/*` gateway ids):
 *    uses only the LAST explicit breakpoint, so a moving conversation-tail
 *    breakpoint writes a fresh cache every round and costs MORE than none —
 *    explicit tail breakpoints are skipped.
 *  - Manual `cache_control` hints already present on any block are preserved
 *    and count toward the 4-breakpoint budget.
 */

export interface CacheTargets {
    readonly tools: boolean;
    readonly system: boolean;
    readonly messagesTail: number;
    readonly maxBreakpoints: number;
}

export const NO_EXPLICIT_CACHE: CacheTargets = Object.freeze({
    tools: false,
    system: false,
    messagesTail: 0,
    maxBreakpoints: 0,
});

export const ANTHROPIC_EXPLICIT_CACHE: CacheTargets = Object.freeze({
    tools: true,
    system: true,
    messagesTail: 1,
    maxBreakpoints: 4,
});

export const QWEN_EXPLICIT_CACHE: CacheTargets = Object.freeze({
    tools: false,
    system: true,
    messagesTail: 1,
    maxBreakpoints: 4,
});

export const EPHEMERAL_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' as const });

/**
 * Determine which explicit `cache_control` breakpoints a route benefits from.
 * Pure, provider-agnostic: inspects `apiFormat`, `modelId`, and `baseUrl`.
 */
export function resolveCacheTargets(input: {
    apiFormat?: string;
    modelId?: string;
    baseUrl?: string;
}): CacheTargets {
    const format = (input.apiFormat ?? '').toLowerCase();
    const id = (input.modelId ?? '').trim().toLowerCase().replace(/^~/, '');
    const base = (input.baseUrl ?? '').toLowerCase();

    if (format === 'google' || id.startsWith('google/') || id.startsWith('gemini') || /generativelanguage/i.test(base)) {
        return NO_EXPLICIT_CACHE;
    }
    if (format === 'messages' || id.startsWith('anthropic/') || /^claude-/i.test(id)) {
        return ANTHROPIC_EXPLICIT_CACHE;
    }
    if (id.startsWith('qwen/') || id.startsWith('alibaba/qwen')) {
        return QWEN_EXPLICIT_CACHE;
    }
    return NO_EXPLICIT_CACHE;
}

type BlockWithCache = Record<string, unknown> & { cache_control?: unknown };

const hasCache = (block: unknown): boolean =>
    Boolean(block && typeof block === 'object' && 'cache_control' in (block as BlockWithCache) && (block as BlockWithCache).cache_control !== undefined);

const countBlockCaches = (blocks: unknown): number => {
    if (!Array.isArray(blocks)) return 0;
    let count = 0;
    for (const b of blocks) {
        if (hasCache(b)) count += 1;
    }
    return count;
};

/**
 * Apply explicit cache breakpoints to an Anthropic `/v1/messages` request body.
 * Returns a shallow-cloned body with `cache_control: { type: 'ephemeral' }`
 * placed on (1) the last tool definition, (2) first & last system blocks, and
 * (3) the last cacheable content block of the trailing `messagesTail` messages.
 */
export function applyAnthropicCacheBreakpoints(
    body: Record<string, unknown>,
    targets: CacheTargets = ANTHROPIC_EXPLICIT_CACHE,
): Record<string, unknown> {
    if (targets.maxBreakpoints <= 0) return body;

    const existingTools = countBlockCaches(body.tools);
    const existingSystem = countBlockCaches(body.system);
    let existingMessages = 0;
    if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
            existingMessages += countBlockCaches((msg as { content?: unknown })?.content);
        }
    }
    let remaining = Math.max(0, targets.maxBreakpoints - (existingTools + existingSystem + existingMessages));
    if (remaining === 0) return body;

    let next: Record<string, unknown> = body;
    const ensureClone = (): Record<string, unknown> => {
        if (next === body) next = { ...body };
        return next;
    };

    // 1. Last tool definition
    if (targets.tools && remaining > 0 && Array.isArray(body.tools) && body.tools.length > 0) {
        const lastIdx = body.tools.length - 1;
        const lastTool = body.tools[lastIdx];
        if (lastTool && typeof lastTool === 'object' && !hasCache(lastTool)) {
            const toolsCopy = body.tools.slice();
            toolsCopy[lastIdx] = { ...(lastTool as Record<string, unknown>), cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
            ensureClone().tools = toolsCopy;
            remaining -= 1;
        }
    }

    // 2. First and last distinct system blocks
    if (targets.system && remaining > 0) {
        if (typeof body.system === 'string' && body.system.length > 0) {
            ensureClone().system = [{ type: 'text', text: body.system, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }];
            remaining -= 1;
        } else if (Array.isArray(body.system) && body.system.length > 0) {
            const sysCopy = body.system.slice();
            const indices = body.system.length === 1 ? [0] : [0, body.system.length - 1];
            let changed = false;
            for (const idx of indices) {
                if (remaining <= 0) break;
                const block = sysCopy[idx];
                if (block && typeof block === 'object' && !hasCache(block)) {
                    sysCopy[idx] = { ...(block as Record<string, unknown>), cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
                    remaining -= 1;
                    changed = true;
                }
            }
            if (changed) ensureClone().system = sysCopy;
        }
    }

    // 3. Trailing conversation messages (advancing tail keeps multi-round tool loops cached)
    if (targets.messagesTail > 0 && remaining > 0 && Array.isArray(body.messages) && body.messages.length > 0) {
        const msgsCopy = body.messages.slice();
        let changed = false;
        let toMark = targets.messagesTail;
        for (let i = msgsCopy.length - 1; i >= 0 && toMark > 0 && remaining > 0; i--) {
            const msg = msgsCopy[i] as { role?: unknown; content?: unknown } | null;
            if (!msg || typeof msg !== 'object') continue;
            if (typeof msg.content === 'string' && msg.content.length > 0) {
                msgsCopy[i] = {
                    ...msg,
                    content: [{ type: 'text', text: msg.content, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }],
                };
                remaining -= 1;
                toMark -= 1;
                changed = true;
            } else if (Array.isArray(msg.content) && msg.content.length > 0) {
                const contentCopy = msg.content.slice();
                let markIdx = -1;
                for (let j = contentCopy.length - 1; j >= 0; j--) {
                    const part = contentCopy[j] as { type?: unknown } | null;
                    if (part && typeof part === 'object' && part.type !== 'thinking' && part.type !== 'redacted_thinking') {
                        markIdx = j;
                        break;
                    }
                }
                if (markIdx >= 0 && !hasCache(contentCopy[markIdx])) {
                    contentCopy[markIdx] = {
                        ...(contentCopy[markIdx] as Record<string, unknown>),
                        cache_control: { ...EPHEMERAL_CACHE_CONTROL },
                    };
                    msgsCopy[i] = { ...msg, content: contentCopy };
                    remaining -= 1;
                    toMark -= 1;
                    changed = true;
                }
            }
        }
        if (changed) ensureClone().messages = msgsCopy;
    }

    return next;
}

/**
 * Apply OpenRouter / OpenAI-compatible gateway cache_control markers for
 * upstream Anthropic or Qwen models routed through `chat_completions`.
 * Leaves standard OpenAI / DeepSeek / Gemini / local models completely untouched.
 */
export function applyGatewayChatCompletionsCache<T extends { role: string; content: unknown }>(
    messages: readonly T[],
    targets: CacheTargets,
): T[] {
    if (targets.maxBreakpoints <= 0 || (!targets.system && targets.messagesTail <= 0)) {
        return messages as T[];
    }
    // Markers the caller already placed spend the same provider budget.
    let remaining = targets.maxBreakpoints;
    for (const msg of messages) remaining -= countBlockCaches(msg?.content);
    if (remaining <= 0) return messages as T[];
    const out = messages.slice();
    let changed = false;

    const markMessage = (idx: number): boolean => {
        if (idx < 0 || idx >= out.length || remaining <= 0) return false;
        const msg = out[idx];
        if (!msg) return false;
        if (typeof msg.content === 'string' && msg.content.length > 0) {
            out[idx] = {
                ...msg,
                content: [{ type: 'text', text: msg.content, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }],
            };
            remaining -= 1;
            changed = true;
            return true;
        }
        if (Array.isArray(msg.content) && msg.content.length > 0) {
            const parts = msg.content.slice();
            let markIdx = -1;
            for (let j = parts.length - 1; j >= 0; j--) {
                const part = parts[j] as { type?: unknown } | null;
                if (part && typeof part === 'object' && part.type !== 'thinking' && part.type !== 'redacted_thinking') {
                    markIdx = j;
                    break;
                }
            }
            if (markIdx >= 0 && !hasCache(parts[markIdx])) {
                parts[markIdx] = { ...(parts[markIdx] as Record<string, unknown>), cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
                out[idx] = { ...msg, content: parts };
                remaining -= 1;
                changed = true;
                return true;
            }
        }
        return false;
    };

    if (targets.system) {
        for (let i = 0; i < out.length && remaining > 0; i++) {
            if (out[i].role === 'system') {
                markMessage(i);
                break;
            }
        }
    }
    if (targets.messagesTail > 0 && remaining > 0) {
        let marked = 0;
        for (let i = out.length - 1; i >= 0 && marked < targets.messagesTail && remaining > 0; i--) {
            if (out[i].role === 'system') continue;
            if (markMessage(i)) marked += 1;
        }
    }

    return changed ? out : (messages as T[]);
}
