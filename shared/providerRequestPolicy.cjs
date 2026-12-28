/**
 * Gemini's thinking settings, and the fixed values of requests to AI providers. Claude's settings are in
 * claudeRequestPolicy.cjs, the allowed addresses in providerAddress.cjs and the reasoning fields in reasoningFields.cjs.
 * Used by the app and the Vite dev proxy, so it has no imports. Rust twin: `crates/august-core/src/policy.rs`. Change
 * both.
 */

'use strict';
/* global module */
// This file runs in Node and in the browser, so the globals it uses are named here.

const GEMINI_THINKING_BUDGETS = {
    low: 2048,
    medium: 4096,
    high: 8192,
    max: 16384,
};

/**
 * Gemini's `thinkingConfig` for an effort: low 2048, medium 4096, high or default 8192, max 16384 tokens. None for
 * 'off', JSON mode and models that are not Gemini. See geminiThinkingBudget for the limit.
 * @param {boolean} [jsonMode]
 * @param {string} [model]
 * @param {string} [effort]
 * @param {number} [maxOutputTokens]
 * @returns {{ includeThoughts: boolean, thinkingBudget: number } | undefined}
 */
function geminiThinkingParams(jsonMode, model, effort, maxOutputTokens) {
    if (jsonMode) return undefined;
    if (effort === 'off') return undefined;
    const id = String(model || '').toLowerCase();
    if (!/gemini|thinking/i.test(id || 'gemini')) return undefined;
    const budget = geminiThinkingBudget(effort, maxOutputTokens);
    return budget === undefined ? undefined : { includeThoughts: true, thinkingBudget: budget };
}

/** At or under this output limit there is no room worth thinking in. */
const MIN_GEMINI_THINKING_ROOM = 1024;

/**
 * The thinking budget for an effort, below the output limit of the call. Gemini counts thinking toward maxOutputTokens
 * and refuses a budget at or above it. With less than MIN_GEMINI_THINKING_ROOM, no thinking is asked for.
 * @param {string} [effort]
 * @param {number} [maxOutputTokens]
 * @returns {number | undefined} undefined ⇒ send no thinkingConfig
 */
function geminiThinkingBudget(effort, maxOutputTokens) {
    const requested = (effort && GEMINI_THINKING_BUDGETS[effort]) || 8192;
    if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return requested;
    if (maxOutputTokens <= MIN_GEMINI_THINKING_ROOM) return undefined;
    return Math.min(requested, maxOutputTokens - 1);
}

const ANTHROPIC_API_VERSION = '2023-06-01';
const DEV_PROVIDER_PROXY_PATH = '/__provider_proxy';
const OLLAMA_TAGS_PATH = '/api/tags';
const GOOGLE_GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const isGoogleGeminiBaseUrl = (baseUrl) => /generativelanguage/i.test(String(baseUrl || ''));
const PROVIDER_REQUEST_TIMEOUT_MS = 120_000;
const PROVIDER_STREAM_TIMEOUT_MS = 300_000;
const PROVIDER_DISCOVERY_TIMEOUT_MS = 15_000;

// The browser has no `module`; vite.config.ts adds the ES export there. Keep the names inline here, so that Node finds
// them as named exports.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        geminiThinkingParams,
        geminiThinkingBudget,
        GEMINI_THINKING_BUDGETS,
        GOOGLE_GEMINI_DEFAULT_BASE,
        isGoogleGeminiBaseUrl,
        ANTHROPIC_API_VERSION,
        DEV_PROVIDER_PROXY_PATH,
        OLLAMA_TAGS_PATH,
        PROVIDER_REQUEST_TIMEOUT_MS,
        PROVIDER_STREAM_TIMEOUT_MS,
        PROVIDER_DISCOVERY_TIMEOUT_MS,
    };
}
