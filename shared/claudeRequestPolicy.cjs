/**
 * claudeRequestPolicy — the settings half of an Anthropic `messages` request:
 * which Claude model takes which thinking form, temperature, output room and
 * prompt-cache breakpoints. Shared by the renderer and the Vite dev proxy like
 * providerRequestPolicy.cjs (dependency-free, served to the browser through the
 * interop plugin in vite.config.ts). The desktop's Rust port is
 * crates/august-core/src/policy.rs and must move in step with this file.
 */

'use strict';
/* global module */

// ─── Extended thinking (Anthropic messages format) ──────────────────────────

/**
 * Thinking-capable Claude model ids. The `thinking` request block is only
 * valid on these — older Claude models 400 on it — so the gate is model-id
 * based (with a manual per-provider override, `thinkingCapable`). Covers the
 * 3.7 / 4 / 4.5 series AND the 5-series ids; the old proxy-side copies of
 * this regex lacked sonnet-5/opus-5, which silently disabled thinking on
 * desktop/dev for the same model that thinks in the browser. Single copy now.
 */
const EXTENDED_THINKING_MODEL_RE = /claude-(?:3-7|3\.7|sonnet-4|opus-4|haiku-4-5|sonnet-5|opus-5|4-5)/i;

/** Family and version out of a Claude id or name: `claude-opus-5-6`,
 *  `anthropic/claude-sonnet-4.6`, `Claude Haiku 5.5`. */
const CLAUDE_VERSION_RE = /claude[-_ ]?(opus|sonnet|haiku|fable|mythos)(?:[-_ ]?(\d+)(?:[-._ ](\d+))?)?/i;

/**
 * How a Claude model takes its thinking settings:
 *   - 'adaptive': the model decides how much to think and `output_config.effort`
 *     steers it. Opus/Sonnet 4.6+, Haiku 5+, every Fable and Mythos. All but
 *     4.6 answer a `budget_tokens` request with a 400.
 *   - 'budget': the older `{type:'enabled', budget_tokens}` block.
 *   - null: not a Claude model that thinks.
 * `rejectsSampling` is true where a `temperature` below 1 is itself a 400 (4.7+).
 *
 * @param {string} [modelId]
 * @param {string} [displayName]
 * @returns {{ thinking: 'adaptive' | 'budget' | null, rejectsSampling: boolean }}
 */
function claudeModelTraits(modelId, displayName) {
    for (const name of [modelId, displayName]) {
        if (typeof name !== 'string' || !name) continue;
        const match = CLAUDE_VERSION_RE.exec(name);
        if (match) {
            const family = match[1].toLowerCase();
            const major = Number(match[2] || 0);
            // A long run of digits is a snapshot date (claude-sonnet-4-20250514).
            const minor = match[3] && match[3].length <= 2 ? Number(match[3]) : 0;
            const alwaysAdaptive = family === 'fable' || family === 'mythos' || (major >= 5 && major < 100);
            if (alwaysAdaptive) return { thinking: 'adaptive', rejectsSampling: true };
            if (family !== 'haiku' && major === 4 && minor >= 6) {
                return { thinking: 'adaptive', rejectsSampling: minor >= 7 };
            }
        }
        if (EXTENDED_THINKING_MODEL_RE.test(name)) return { thinking: 'budget', rejectsSampling: false };
        // A versioned id is the answer; the display name only fills a silent one.
        if (match && match[2]) break;
    }
    return { thinking: null, rejectsSampling: false };
}

/** Whether a forced tool call is accepted: never by a model that thinks. */
const canForceToolCall = (modelId, displayName, capabilityOverride) =>
    capabilityOverride !== true && claudeModelTraits(modelId, displayName).thinking === null;

/** Chain-of-thought budget as a fraction of max_tokens (kept below it). */
const THINKING_BUDGET_DEFAULT_FRACTION = 0.35;

/** Budget fraction per requested reasoning-effort tier — a 'budget' model has
 *  no native effort param, so Low/Medium/High/Max must actually
 *  change the thinking budget or the composer knob does nothing on Claude.
 *  'auto' and unknown tiers keep the historical default fraction. */
const THINKING_BUDGET_FRACTIONS = {
    low: 0.15,
    medium: 0.35,
    high: 0.55,
    max: 0.85,
};

/** Anthropic's own minimum is 1024; below that the block is rejected, and a
 *  request whose whole budget is that small is a connection test, not a
 *  reasoning call. */
const MIN_EFFECTIVE_THINKING_TOKENS = 1024;

/** Messages-format default temperature — matches chat_completions/responses
 *  (Anthropic's own API default is 1.0; leaving it unset made the same task
 *  sample at different values per format and polluted calibration data). */
const ANTHROPIC_DEFAULT_TEMPERATURE = 0.7;

/**
 * Whether a model id (or, secondarily, a provider/display name — helps proxy
 * routes whose model id is generic) is Claude-extended-thinking-capable.
 * `capabilityOverride` is the provider's manual `thinkingCapable` flag:
 * true = force thinking on, false = force off, undefined = decide by regex.
 *
 * @param {string} [modelId]
 * @param {string} [displayName]
 * @param {boolean} [capabilityOverride]
 * @returns {boolean}
 */
function isExtendedThinkingModel(modelId, displayName, capabilityOverride) {
    if (capabilityOverride === true) return true;
    if (capabilityOverride === false) return false;
    return claudeModelTraits(modelId, displayName).thinking !== null;
}

/**
 * Anthropic budget_tokens for a call: effort-scaled, clamped so that
 * MIN_EFFECTIVE_THINKING_TOKENS <= budget <= maxTokens - 1 (Anthropic
 * requires budget_tokens < max_tokens). Callers must only invoke this when
 * maxTokens exceeds the floor (see anthropicShouldSendThinking).
 *
 * @param {number} maxTokens
 * @param {string} [effort] 'low' | 'medium' | 'high' | 'max' | other = default
 * @returns {number}
 */
function claudeThinkingBudgetTokens(maxTokens, effort) {
    const fraction = Object.prototype.hasOwnProperty.call(THINKING_BUDGET_FRACTIONS, effort ?? '')
        ? THINKING_BUDGET_FRACTIONS[effort]
        : THINKING_BUDGET_DEFAULT_FRACTION;
    return Math.min(
        maxTokens - 1,
        Math.max(MIN_EFFECTIVE_THINKING_TOKENS, Math.floor(maxTokens * fraction)),
    );
}

/**
 * Whether to request extended thinking on an Anthropic messages call.
 * Gated on: not JSON mode (structured output and extended thinking are
 * mutually exclusive), the composer's explicit 'off' tier, enough headroom
 * for the 1024 <= budget < max_tokens constraint, and model eligibility
 * (regex list or the manual override).
 *
 * @param {{
 *   modelId?: string,
 *   displayName?: string,
 *   capabilityOverride?: boolean,
 *   maxTokens?: number,
 *   jsonMode?: boolean,
 *   reasoningEffort?: string,
 * }} input
 * @returns {boolean}
 */
function anthropicShouldSendThinking(input) {
    const opts = input || {};
    if (opts.jsonMode) return false;
    // The composer's explicit no-think toggle wins over the model gate.
    if (opts.reasoningEffort === 'off') return false;
    const maxTokens = opts.maxTokens === undefined ? 4096 : opts.maxTokens;
    // Connection tests still pass tiny maxTokens; below the floor thinking
    // is pointless (and budget_tokens could not stay under max_tokens).
    if (!(maxTokens > MIN_EFFECTIVE_THINKING_TOKENS)) return false;
    return isExtendedThinkingModel(opts.modelId, opts.displayName, opts.capabilityOverride);
}

/** Effort tiers `output_config.effort` accepts, by the composer's own names.
 *  'off' is the lowest tier: the current models cannot turn thinking off. */
const CLAUDE_EFFORT = { off: 'low', low: 'low', medium: 'medium', high: 'high', max: 'max' };

/**
 * The coupled messages-format body fields: temperature, thinking and effort.
 * Returns the fields the transport must apply; an undefined field is not sent.
 *   - adaptive model → `thinking: {type:'adaptive'}` + `output_config.effort`,
 *     no temperature. 'off', JSON mode and a tiny budget send no thinking block.
 *   - budget model, thinking active → `{type:'enabled', budget_tokens}` and no
 *     temperature (Anthropic 400s on temperature while thinking is enabled).
 *   - otherwise → `temperature: explicit ?? 0.7`.
 *
 * `toolContinuation` says the request answers a tool call. A budget model
 * requires the signed thinking block of that call back, and this app does not
 * keep signatures, so those rounds run without thinking. An adaptive model
 * accepts the turn without it.
 *
 * @param {{
 *   modelId?: string,
 *   displayName?: string,
 *   capabilityOverride?: boolean,
 *   maxTokens?: number,
 *   temperature?: number,
 *   jsonMode?: boolean,
 *   reasoningEffort?: string,
 *   toolContinuation?: boolean,
 * }} input
 * @returns {{
 *   temperature: number | undefined,
 *   thinking: { type: 'enabled', budget_tokens: number } | { type: 'adaptive', display: 'summarized' } | undefined,
 *   output_config: { effort: string } | undefined,
 * }}
 */
function anthropicThinkingFields(input) {
    const opts = input || {};
    const maxTokens = opts.maxTokens === undefined ? 4096 : opts.maxTokens;
    const requested = typeof opts.temperature === 'number' ? opts.temperature : ANTHROPIC_DEFAULT_TEMPERATURE;
    const traits = claudeModelTraits(opts.modelId, opts.displayName);
    const temperature = traits.rejectsSampling ? undefined : requested;
    const think = anthropicShouldSendThinking({ ...opts, maxTokens });
    if (traits.thinking === 'adaptive') {
        const effort = opts.capabilityOverride === false ? undefined : CLAUDE_EFFORT[opts.reasoningEffort ?? ''];
        return {
            temperature: think ? undefined : temperature,
            // The default display is an empty block; the Thinking row needs text.
            thinking: think ? { type: 'adaptive', display: 'summarized' } : undefined,
            output_config: effort ? { effort } : undefined,
        };
    }
    if (!think || opts.toolContinuation) return { temperature, thinking: undefined, output_config: undefined };
    return {
        temperature: undefined,
        thinking: { type: 'enabled', budget_tokens: claudeThinkingBudgetTokens(maxTokens, opts.reasoningEffort) },
        output_config: undefined,
    };
}

/** Answer room for a Claude model that decides its own thinking: thinking is
 *  billed INSIDE max_tokens, so a ceiling sized for the answer alone can be
 *  spent before the first word. A ceiling costs nothing unless it is used. */
const CLAUDE_OUTPUT_FLOOR = { off: 4096, low: 4096, medium: 8192, high: 16384, max: 32000 };

/**
 * @param {string | undefined} modelId
 * @param {string | undefined} displayName
 * @param {number | undefined} requested
 * @param {string} [effort]
 * @returns {number | undefined} the ceiling to ask for; unchanged for every other model
 */
function claudeOutputCeiling(modelId, displayName, requested, effort) {
    if (claudeModelTraits(modelId, displayName).thinking !== 'adaptive') return requested;
    return Math.max(requested ?? 4096, CLAUDE_OUTPUT_FLOOR[effort ?? ''] ?? 8192);
}

/**
 * Settings a current Claude model refuses on an OpenAI-shaped body too:
 * a temperature below 1 and a forced tool call.
 * @param {Record<string, any>} body
 */
function dropUnsupportedClaudeParams(body) {
    if (!claudeModelTraits(typeof body.model === 'string' ? body.model : '').rejectsSampling) return;
    delete body.temperature;
    if (body.tool_choice === 'required') body.tool_choice = 'auto';
}

// ─── Prompt caching (Anthropic messages format) ─────────────────────────────

/**
 * The one cache breakpoint the app places: the system prompt.
 *
 * Anthropic matches caches on an exact prefix and `cache_control` is only
 * valid on a content block — a string `system` cannot carry it. The system
 * prompt is the largest stable part of a desk turn (harness contract + desk
 * mandate + skill index), so it is the breakpoint that pays on rounds 2..N;
 * the conversation after it changes every round and is deliberately unmarked.
 *
 * The system block must stay BYTE-IDENTICAL between the rounds of a turn.
 * Anything that varies per request (a timestamp, a per-turn notice) belongs in
 * the messages array, not here — one changed byte invalidates the prefix.
 * Below the provider's minimum cacheable size this is a no-op, not an error.
 *
 * @param {string} text
 * @returns {Array<{ type: 'text', text: string, cache_control: { type: 'ephemeral' } }> | undefined}
 */
function anthropicCachedSystem(text) {
    if (typeof text !== 'string' || text.length === 0) return undefined;
    return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

/**
 * Place up to 4 ephemeral cache breakpoints on an Anthropic `/v1/messages`
 * body: last tool definition, first/last system block, and trailing message.
 * Preserves any manual `cache_control` markers already present.
 *
 * @param {Record<string, unknown>} body
 * @returns {Record<string, unknown>}
 */
function applyAnthropicCachePolicy(body) {
    if (!body || typeof body !== 'object') return body;
    const hasCache = (b) => Boolean(b && typeof b === 'object' && b.cache_control !== undefined);
    const countCaches = (arr) => (Array.isArray(arr) ? arr.reduce((n, b) => n + (hasCache(b) ? 1 : 0), 0) : 0);
    let existing = countCaches(body.tools) + countCaches(body.system);
    if (Array.isArray(body.messages)) {
        for (const m of body.messages) existing += countCaches(m && m.content);
    }
    let remaining = Math.max(0, 4 - existing);
    if (remaining === 0) return body;
    const next = { ...body };
    if (Array.isArray(next.tools) && next.tools.length > 0 && remaining > 0) {
        const lastIdx = next.tools.length - 1;
        if (!hasCache(next.tools[lastIdx])) {
            const toolsCopy = next.tools.slice();
            toolsCopy[lastIdx] = { ...toolsCopy[lastIdx], cache_control: { type: 'ephemeral' } };
            next.tools = toolsCopy;
            remaining -= 1;
        }
    }
    if (typeof next.system === 'string' && next.system.length > 0 && remaining > 0) {
        next.system = [{ type: 'text', text: next.system, cache_control: { type: 'ephemeral' } }];
        remaining -= 1;
    } else if (Array.isArray(next.system) && next.system.length > 0 && remaining > 0) {
        const sysCopy = next.system.slice();
        const indices = sysCopy.length === 1 ? [0] : [0, sysCopy.length - 1];
        for (const idx of indices) {
            if (remaining <= 0) break;
            if (sysCopy[idx] && typeof sysCopy[idx] === 'object' && !hasCache(sysCopy[idx])) {
                sysCopy[idx] = { ...sysCopy[idx], cache_control: { type: 'ephemeral' } };
                remaining -= 1;
            }
        }
        next.system = sysCopy;
    }
    if (Array.isArray(next.messages) && next.messages.length > 0 && remaining > 0) {
        const msgsCopy = next.messages.slice();
        for (let i = msgsCopy.length - 1; i >= 0 && remaining > 0; i--) {
            const m = msgsCopy[i];
            if (!m || typeof m !== 'object') continue;
            if (typeof m.content === 'string' && m.content.length > 0) {
                msgsCopy[i] = { ...m, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] };
                break;
            }
            if (Array.isArray(m.content) && m.content.length > 0) {
                const cCopy = m.content.slice();
                let markIdx = -1;
                for (let j = cCopy.length - 1; j >= 0; j--) {
                    if (cCopy[j] && typeof cCopy[j] === 'object' && cCopy[j].type !== 'thinking' && cCopy[j].type !== 'redacted_thinking') {
                        markIdx = j;
                        break;
                    }
                }
                if (markIdx >= 0 && !hasCache(cCopy[markIdx])) {
                    cCopy[markIdx] = { ...cCopy[markIdx], cache_control: { type: 'ephemeral' } };
                    msgsCopy[i] = { ...m, content: cCopy };
                    break;
                }
            }
        }
        next.messages = msgsCopy;
    }
    return next;
}

/**
 * The EFFECTIVE temperature per (API format × thinking state). This is the
 * one table the app promises, and the transport tests assert it:
 *
 *   format            | thinking active | temperature sent
 *   ------------------|-----------------|-----------------
 *   chat_completions  | n/a             | explicit, else 0.7
 *   responses         | n/a             | explicit, else 0.7
 *   google            | n/a             | explicit, else 0.7
 *   messages          | no              | explicit, else 0.7
 *   messages          | yes             | OMITTED (Anthropic 400s on both)
 *   any               | Claude 4.7+     | OMITTED (the model refuses it)
 *
 * Before this existed the trader could see "0.4" beside a call that sent
 * nothing at all, because the messages transport drops temperature when
 * thinking is on. The caller gets the requested value AND what actually
 * went on the wire, so the distinction is never silent.
 *
 * @param {{
 *   apiFormat?: string,
 *   temperature?: number,
 *   modelId?: string,
 *   displayName?: string,
 *   capabilityOverride?: boolean,
 *   maxTokens?: number,
 *   jsonMode?: boolean,
 *   reasoningEffort?: string,
 * }} input
 * @returns {{ temperature: number | undefined, requested: number, omittedBecause: 'thinking' | 'model' | null }}
 */
function effectiveTemperature(input) {
    const opts = input || {};
    const requested = typeof opts.temperature === 'number' ? opts.temperature : ANTHROPIC_DEFAULT_TEMPERATURE;
    const refused = claudeModelTraits(opts.modelId).rejectsSampling;
    if (opts.apiFormat !== 'messages') {
        if (refused && opts.apiFormat === 'chat_completions') return { temperature: undefined, requested, omittedBecause: 'model' };
        return { temperature: requested, requested, omittedBecause: null };
    }
    const fields = anthropicThinkingFields({
        modelId: opts.modelId,
        displayName: opts.displayName,
        capabilityOverride: opts.capabilityOverride,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        jsonMode: opts.jsonMode,
        reasoningEffort: opts.reasoningEffort,
    });
    return fields.temperature === undefined
        ? { temperature: undefined, requested, omittedBecause: fields.thinking ? 'thinking' : 'model' }
        : { temperature: fields.temperature, requested, omittedBecause: null };
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        isExtendedThinkingModel,
        claudeModelTraits,
        canForceToolCall,
        claudeThinkingBudgetTokens,
        anthropicShouldSendThinking,
        anthropicThinkingFields,
        claudeOutputCeiling,
        dropUnsupportedClaudeParams,
        anthropicCachedSystem,
        applyAnthropicCachePolicy,
        effectiveTemperature,
        EXTENDED_THINKING_MODEL_RE,
        MIN_EFFECTIVE_THINKING_TOKENS,
        ANTHROPIC_DEFAULT_TEMPERATURE,
        THINKING_BUDGET_FRACTIONS,
    };
}
