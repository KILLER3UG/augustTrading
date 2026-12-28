/**
 * Where a model's reasoning is found in an answer, and how it is asked for. Every gateway puts it in other fields. Used
 * by the app and the Vite dev proxy, so it has no imports. Rust twin: `crates/august-core/src/policy.rs`. Change both.
 */

'use strict';
/* global URL, module */
// This file runs in Node and in the browser, so the globals it uses are named here.

/**
 * Which gateway a provider is, by its URL. The name can be anything, and a custom row for OpenRouter or Kilo needs that
 * gateway's format too.
 */
function classifyReasoningGateway(baseUrl) {
    let host;
    try { host = new URL(String(baseUrl || '')).hostname.toLowerCase(); }
    catch { host = String(baseUrl || '').toLowerCase(); }
    if (/(^|\.)openrouter\.ai$/.test(host)) return 'openrouter';
    if (/(^|\.)(?:kilocode\.ai|kilocode\.com|kilo\.ai)$/.test(host)) return 'kilocode';
    return null;
}

/** Join pieces of reasoning. A piece that another field already has is left out. */
function mergeReasoningParts(parts, separator = '') {
    const unique = [];
    for (const part of parts) {
        if (typeof part !== 'string' || part.length === 0) continue;
        if (unique.some(existing => existing.includes(part))) continue;
        for (let i = unique.length - 1; i >= 0; i--) {
            if (part.includes(unique[i])) unique.splice(i, 1);
        }
        unique.push(part);
    }
    return unique.join(separator);
}

/**
 * The reasoning text in any of the forms gateways use. The items of a list are joined as they are, so that short pieces
 * are never taken for repeats.
 */
function extractReasoningPayload(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(extractReasoningPayload).join('');
    if (value && typeof value === 'object') {
        // Encrypted reasoning can be read only by the model.
        if (/encrypted|redacted/i.test(String(value.type || ''))) return '';
        return mergeReasoningParts([
            value.text, value.summary, value.thinking, value.thought,
            value.content, value.reasoning, value.reasoning_content,
        ].map(extractReasoningPayload));
    }
    return '';
}

/**
 * All reasoning fields together. A gateway can send a plain field and `reasoning_details` in one chunk, and taking only
 * the first would lose text.
 */
function extractReasoningFields(record) {
    if (!record || typeof record !== 'object') return '';
    return mergeReasoningParts([
        record.reasoning_content, record.reasoning, record.reasoning_text,
        record.thinking, record.thought, record.reasoning_details,
    ].map(extractReasoningPayload));
}

/** Split the parts of an answer into text and reasoning. `<think>` tags inside the text are handled later, by the app. */
function splitChatContentPayload(content) {
    if (typeof content === 'string') return { text: content, reasoning: '' };
    if (!Array.isArray(content)) return { text: '', reasoning: '' };
    const texts = [];
    const thoughts = [];
    for (const part of content) {
        if (typeof part === 'string') { texts.push(part); continue; }
        if (!part || typeof part !== 'object') continue;
        const type = String(part.type || '');
        if (type === 'thinking' || type === 'reason' || type === 'reasoning' || part.thought === true) {
            const inner = typeof part.thinking === 'string' ? part.thinking : part.text;
            if (typeof inner === 'string') thoughts.push(inner);
        } else if (typeof part.text === 'string') {
            texts.push(part.text);
        }
    }
    return { text: texts.join('\n'), reasoning: thoughts.join('') };
}

/**
 * Whether the answer is a stream. A provider that ignored `stream:true` sends JSON, which must be read whole. Without a
 * content type it is treated as a stream.
 */
function isEventStreamResponse(response) {
    const type = String((response && response.headers && response.headers.get('content-type')) || '').toLowerCase();
    return type.includes('text/event-stream') || !type.includes('application/json');
}

/** Ask for the reasoning as a separate field, from hosts that can send it. */
function requestReasoningSideChannel(config, params, reasoningEffort) {
    if (reasoningEffort === 'off') return;
    const host = `${(config && config.baseUrl) || ''} ${(config && config.selectedModel) || ''}`;
    if (classifyReasoningGateway(config && config.baseUrl)
        || /deepseek|groq.com|together.xyz|fireworks.ai|siliconflow/i.test(host)) {
        params.include_reasoning = true;
    }
}

// The browser has no `module`; vite.config.ts adds the ES export there. Keep the names inline here, so that Node finds
// them as named exports.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        classifyReasoningGateway,
        requestReasoningSideChannel,
        extractReasoningFields,
        extractReasoningPayload,
        mergeReasoningParts,
        splitChatContentPayload,
        isEventStreamResponse,
    };
}
