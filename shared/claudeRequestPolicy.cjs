/**
 * The settings each Claude model gets in an Anthropic `messages` request: thinking, temperature, room for the answer
 * and prompt caching. Used by the app and the Vite dev proxy, so it has no imports. Rust twin:
 * `crates/august-core/src/policy.rs`. Change both.
 */

'use strict';
/* global module */

/**
 * Claude models that can think. Older ones answer a `thinking` block with a 400. The provider's `thinkingCapable`
 * setting overrides this.
 */
const EXTENDED_THINKING_MODEL_RE = /claude-(?:3-7|3\.7|sonnet-4|opus-4|haiku-4-5|sonnet-5|opus-5|4-5)/i;

/** Family and version out of a Claude id or name: `claude-opus-5-6`,
 *  `anthropic/claude-sonnet-4.6`, `Claude Haiku 5.5`. */
const CLAUDE_VERSION_RE = /claude[-_ ]?(opus|sonnet|haiku|fable|mythos)(?:[-_ ]?(\d+)(?:[-._ ](\d+))?)?/i;

/**
 * How a Claude model takes its thinking settings:
 * - 'adaptive': the model decides how much to think, guided by `output_config.effort`. Opus and Sonnet from 4.6, Haiku
 *   from 5, every Fable and Mythos. All but 4.6 answer `budget_tokens` with a 400.
 * - 'budget': the older `{type:'enabled', budget_tokens}` block.
 * - null: not a Claude model that thinks.
 * `rejectsSampling` is true for models from 4.7, which refuse a `temperature` below 1.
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

/**
 * The share of the output that a 'budget' model may think with, by effort. These models have no effort setting, so
 * without this the trader's choice would do nothing. 'auto' and unknown names use the default.
 */
const THINKING_BUDGET_FRACTIONS = {
    low: 0.15,
    medium: 0.35,
    high: 0.55,
    max: 0.85,
};

/** Anthropic refuses a smaller thinking budget. A request with so little room is a connection test. */
const MIN_EFFECTIVE_THINKING_TOKENS = 1024;

/** Same default temperature as the other formats. Anthropic's own is 1.0, and calls would then differ by format. */
const ANTHROPIC_DEFAULT_TEMPERATURE = 0.7;

/**
 * Whether a Claude model can think, from its id, or else its shown name (some gateways use a generic id).
 * `capabilityOverride` is the provider's `thinkingCapable` setting and wins when it is set.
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
 * Anthropic's `budget_tokens` for this effort, from MIN_EFFECTIVE_THINKING_TOKENS to maxTokens - 1. Check
 * anthropicShouldSendThinking first.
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
 * Whether to ask for thinking: the model can, the effort is not 'off', there is enough room, and it is not JSON mode,
 * which excludes thinking.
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
    // Too little room for a thinking budget, as in a connection test.
    if (!(maxTokens > MIN_EFFECTIVE_THINKING_TOKENS)) return false;
    return isExtendedThinkingModel(opts.modelId, opts.displayName, opts.capabilityOverride);
}

/**
 * The effort names of the app and what `output_config.effort` gets. 'off' is the lowest one, because current models
 * can't stop thinking.
 */
const CLAUDE_EFFORT = { off: 'low', low: 'low', medium: 'medium', high: 'high', max: 'max' };

/**
 * The temperature, thinking and effort fields of a request. An undefined field is not sent.
 * - Adaptive model: `thinking: {type:'adaptive'}` and `output_config.effort`, no temperature. No thinking block for
 *   'off', JSON mode or a tiny budget.
 * - Budget model that thinks: `{type:'enabled', budget_tokens}`, no temperature, because Anthropic refuses both
 *   together.
 * - Otherwise: the given temperature, or 0.7.
 * A budget model wants its signed thinking block back with a tool result. August does not keep it, so with
 * `toolContinuation` these models run without thinking.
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

/**
 * The least room for an answer of a Claude model that decides its own thinking. Thinking counts toward max_tokens, so a
 * small limit can be spent before the first word. Unused room costs nothing.
 */
const CLAUDE_OUTPUT_FLOOR = { off: 4096, low: 4096, medium: 8192, high: 16384, max: 32000 };

/**
 * The output limit to ask for. Only these Claude models get a higher one.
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
 * Remove what a current Claude model refuses in an OpenAI-style body too: a temperature below 1 and a forced tool call.
 * @param {Record<string, any>} body
 */
function dropUnsupportedClaudeParams(body) {
    if (!claudeModelTraits(typeof body.model === 'string' ? body.model : '').rejectsSampling) return;
    delete body.temperature;
    if (body.tool_choice === 'required') body.tool_choice = 'auto';
}

/**
 * The system prompt with a cache mark. Anthropic caches by exact prefix, and only a content block can carry the mark,
 * not a plain string. The system prompt is the largest part that stays the same between the rounds of a turn.
 * It must stay the same to the last byte within a turn. Put anything that changes per request, such as a time, in the
 * messages. A prompt below the provider's minimum size is just not cached.
 * @param {string} text
 * @returns {Array<{ type: 'text', text: string, cache_control: { type: 'ephemeral' } }> | undefined}
 */
function anthropicCachedSystem(text) {
    if (typeof text !== 'string' || text.length === 0) return undefined;
    return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

/**
 * Add up to 4 cache marks to an Anthropic body: the last tool, the first and last system block, and the last message.
 * Marks that are already there stay.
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
 * The temperature that is really sent, beside the one that was asked for. The app shows both.
 *   format            | thinking | temperature sent
 *   ------------------|----------|--------------------
 *   chat_completions  | any      | given, else 0.7
 *   responses         | any      | given, else 0.7
 *   google            | any      | given, else 0.7
 *   messages          | no       | given, else 0.7
 *   messages          | yes      | none
 *   any               | Claude from 4.7 | none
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
