/**
 * Talks to every AI provider, in four formats: `chat_completions` (OpenAI and most others), `messages` (Anthropic),
 * `responses` (OpenAI Responses) and `google` (Gemini). With or without streaming, with images, JSON answers and tool
 * calls.
 */

import OpenAI from 'openai';
import { ProviderConfig } from '../../types/provider';
import { withRetry, withStreamOpenRetry, ProviderName } from '../../utils/apiErrorUtils';
import type { RetryAttemptInfo } from '../../utils/retryPolicyCore';
import { assertValidProviderUrl } from '../../utils/providerUrlValidation';
import { parseTolerantJsonObject } from '../analysis/toolArgCoercionCore';
import {
    extractReasoningPayload,
    extractReasoningFields,
    mergeReasoningParts,
    geminiThinkingParams,
    requestReasoningSideChannel,
    ANTHROPIC_API_VERSION,
    DEV_PROVIDER_PROXY_PATH,
    PROVIDER_REQUEST_TIMEOUT_MS,
    PROVIDER_STREAM_TIMEOUT_MS,
} from '../../../shared/providerRequestPolicy.cjs';
import { claudeOutputCeiling, dropUnsupportedClaudeParams } from '../../../shared/claudeRequestPolicy.cjs';

import { recordProviderSuccess, recordProviderError } from '../infrastructure/ProviderHealthService';
import { applyReasoningToChatParams, buildReasoningPatch, detectWireCapabilities } from './reasoningControls';
import { resolveModelOverride, retryAttemptsForPolicy } from './modelCatalogCore';
import { anthropicWireAudit, buildAnthropicRequest, readAnthropicToolCalls } from './anthropicRequest';
import { joinSystemMessages, toResponsesInput } from './providerRequestMappers';
import type { WireBody, WireChatChoice, WireChatMessage, WireStreamChunk } from './providerWireShapes';
import { applyGatewayChatCompletionsCache, resolveCacheTargets } from './cachePolicyCore';
// Must load before the first request: it registers the check that `reasoningControls` uses.
import '../learning/harnessLessons';
import { extractFinishReason, FinishReason, normalizeFinishReason, recordFinishReason, truncatesOutput } from '../../utils/finishReason';
import { compactForWire } from './contextCompact';
import { contextLengthLimitFromError, recordMeasuredContextWindow } from '../../utils/contextWindow';
import { extractTokenUsage, TokenUsage } from '../../utils/tokenUsage';
import { observePromptRatio } from '../../utils/tokenEstimate';
import type { ElectronUpdateStatus } from '../../types/electron';
import { chatMessagesToGemini, googleGenerateUrl, parseGeminiResponse } from '../../utils/googleGeminiFormat';
import { localCliWebFallbackTransport } from './localCliProvider';
import { createThinkingStreamGate, extractAndStripThinkBlocks } from '../../utils/thinkingSplit';
import { REASONING_CHANNEL_PROMPT } from '../../constants/prompts/chatPrompts';

// The per-provider request mappers live in providerRequestMappers; re-exported
// here so this service's public surface is unchanged.
export { joinSystemMessages, toResponsesInput } from './providerRequestMappers';

/** What a thrown provider failure carries: the HTTP status, a provider code
 *  and the provider's own message, each optional. */
type ProviderError = Error & { status?: unknown; code?: unknown; providerMessage?: string };

/** `status` off anything thrown, read exactly as `error?.status` would. */
const statusOf = (error: unknown): unknown => (error as { status?: unknown } | null | undefined)?.status;

interface ElectronProviderBridge {
    isElectron?: boolean;
        providerChat?: (request: {
        config: ProviderConfig;
        messages: ChatMessage[];
        requestId?: string;
        maxTokens?: number;
        temperature?: number;
        jsonMode?: boolean;
        /** How hard the model should think. The desktop and the dev proxy need it to set the thinking budget. */
        reasoningEffort?: NonNullable<ChatRequestOptions['reasoningEffort']>;
        /** Pre-resolved (capability-checked) constrained-decoding schema for
         *  chat_completions; undefined = never send json_schema. */
        jsonSchema?: ChatRequestOptions['jsonSchema'];
        tools?: ChatRequestOptions['tools'];
        toolChoice?: ChatRequestOptions['toolChoice'];
        /** Fields for the thinking level, added to the request. Without them some gateways think as much as they like. */
        reasoningPatch?: Record<string, unknown>;
        /** Opt into live SSE: main parses the response stream and pushes
         *  deltas over `provider:chunk` while the invoke promise still
         *  resolves with the accumulated final result. */
        stream?: boolean;
    }) => Promise<{ ok: boolean; text?: string; reasoning?: string; usage?: TokenUsage; toolCalls?: ChatTurnResult['toolCalls']; assistantMessage?: ChatMessage; /** Raw provider stop signal (finish_reason / stop_reason / status / finishReason), normalized renderer-side. */ finishReason?: string; status?: number; code?: string; message?: string }>;
    /** Subscribe to streamed deltas of a stream:true providerChat call. */
    onProviderChunk?: (callback: (chunk: { requestId: string; type: 'text' | 'reasoning'; delta: string }) => void) => (() => void) | void;
    cancelProviderChat?: (requestId: string) => Promise<boolean>;
    discoverModels?: (config: {
        baseUrl: string;
        apiKey: string;
        apiFormat: ProviderConfig['apiFormat'];
    }) => Promise<{ ok: boolean; status?: number; body?: string; message?: string }>;
    // What the desktop app offers besides providers.
    platform?: string;
    setTitleBarOverlay?: (opts: { color?: string; symbolColor?: string; height?: number }) => Promise<boolean>;
    getVersion?: () => Promise<string>;
    /** A Windows notification; false where the platform has none. */
    showNotification?: (title: string, body: string, silent: boolean) => Promise<boolean>;
    /** The window is visible, not minimized, and has the keyboard. */
    isWindowInFront?: () => Promise<boolean>;
    /** While on, closing the window hides August to the tray. */
    setKeepRunning?: (on: boolean) => Promise<void>;
    checkForUpdates?: () => Promise<ElectronUpdateStatus | null>;
    downloadUpdate?: () => Promise<ElectronUpdateStatus | null>;
    installUpdate?: () => Promise<ElectronUpdateStatus | null>;
    getUpdateStatus?: () => Promise<ElectronUpdateStatus | null>;
    /** Fired by the restart-animation overlay once it has played. */
    quitNow?: () => void;
    /** Subscribe to pushed status; returns an unsubscribe (or void). */
    onUpdateStatus?: (callback: (status: ElectronUpdateStatus) => void) => (() => void) | void;
    /** safeStorage (OS keychain) encrypt/decrypt for API keys at rest. */
    encryptSecret?: (plaintext: string) => Promise<string | null>;
    decryptSecret?: (payload: string) => Promise<string | null>;
    /** Lets the model read and change August's own source code. The desktop app limits what it can reach. */
    repo?: {
        info: () => Promise<{ ok: true; available: boolean; root?: string; reason?: string; serving?: string; servingReason?: string | null } | { ok: false; error: string }>;
        list: (rel?: string) => Promise<{ ok: boolean; path?: string; entries?: Array<{ path: string; dir: boolean }>; error?: string }>;
        read: (rel: string) => Promise<{ ok: boolean; path?: string; content?: string; error?: string }>;
        write: (rel: string, content: string) => Promise<{ ok: boolean; path?: string; checkpoint?: string; error?: string }>;
        apply: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; script?: string | null; output?: string | null; error?: string | null; applied?: string | null; note?: string }>;
        /** Starts the background self-host setup and returns at once; a
         *  second call (or `info().setup`) reports its progress. */
        setup: () => Promise<{ ok: boolean; started?: boolean; running?: boolean; root?: string; step?: string | null; note?: string; error?: string; setup?: { running: boolean; step: string | null; ok: boolean | null; error: string | null; output: string | null } }>;
    };
    /** MCP servers run in `crates/august-runtime/src/mcp.rs`. Headers and environment values never come across. */
    mcp?: {
        connect: (config: Record<string, unknown>) => Promise<{ ok: boolean; status?: Record<string, unknown>; error?: string }>;
        disconnect: (id: string) => Promise<{ ok: boolean }>;
        listTools: (id: string) => Promise<{ ok: boolean; tools?: Array<Record<string, unknown>>; error?: string }>;
        callTool: (
            serverId: string,
            toolName: string,
            args: Record<string, unknown>,
            timeoutMs?: number,
        ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
        status: () => Promise<Array<Record<string, unknown>>>;
    };
}

declare global {
    interface Window {
        electronAPI?: ElectronProviderBridge;
    }
}

export type ContentPart =
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } };

/** A chat message. `content` may be a plain string or an array of content parts (vision). */
export interface ChatMessage {
    role: string;
    content: string | ContentPart[] | null;
    /** OpenAI-style tool calls on assistant turns. */
    tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
    }>;
    /** OpenAI-style tool result linkage. */
    tool_call_id?: string;
    name?: string;
}

export interface ChatRequestOptions {
    maxTokens?: number;
    temperature?: number;
    /** Request JSON object output (chat_completions only uses response_format). */
    jsonMode?: boolean;
    /** Abort signal for cancellation. */
    signal?: AbortSignal;
    onReasoning?: (reasoning: string) => void;
    /** Fired when a prefilled template emits a closing `</think>` with no opening tag. */
    onOrphanThinkClose?: () => void;
    onUsage?: (usage: TokenUsage) => void;
    /** Why the model stopped, normalized across all four wire formats. Fires
     *  once per completed call. 'length' means the answer was cut off, which a
     *  caller parsing the tail of the text has to know. */
    onFinishReason?: (reason: FinishReason) => void;
    /** OpenAI-style tool definitions (chat_completions). */
    tools?: Array<{
        type: 'function';
        function: {
            name: string;
            description: string;
            parameters: Record<string, unknown>;
        };
    }>;
    toolChoice?: 'auto' | 'none' | 'required';
    /** Tool calls in a stream arrive in pieces. They are handed over together at the end. */
    onStreamToolCalls?: (calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) => void;
    /** Runs as soon as one tool call is complete, so that a lookup can start while the answer is still coming. */
    onStreamToolCallReady?: (call: { id: string; name: string; arguments: Record<string, unknown> }) => void;
    /**
     * Asks for JSON of this shape. A provider that refuses it gets a simpler request, and the caller still checks the
     * result. Only for `chat_completions`.
     */
    jsonSchema?: { name?: string; schema: Record<string, unknown> };
    /** The chat was shortened because the provider refused its length. Show the line, so that the trader knows. */
    onContextCompact?: (line: string) => void;
    /** Runs before each wait for another try, so that the chat can show it. A stop ends the wait. */
    onRetryAttempt?: (info: RetryAttemptInfo) => void;
}

export interface ChatTurnResult {
    text: string;
    reasoning: string;
    toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    /** Raw assistant message for appending into a tool loop (chat_completions). */
    assistantMessage?: ChatMessage;
    /** `unknown` means that the provider gave no reason. It doesn't mean that the answer is complete. */
    finishReason: FinishReason;
    /** The answer was cut off at the token ceiling. Consumers must not treat a
     *  truncated body as complete: the verdict parser and the CONVICTION probe
     *  both read the tail of the text. */
    truncated: boolean;
}

/** Reports why the model stopped, to the caller and to the count of the run. */
function reportFinishReason(_config: ProviderConfig, reason: FinishReason, options?: ChatRequestOptions): void {
    // Each run counts only its own requests.
    if (options?.onFinishReason) options.onFinishReason(reason);
    else recordFinishReason(reason);
    // The sink was called above; a second call doubled every run's tally.
}

/** Extract, report and return the stop signal from any response body shape. */
function observeFinishReason(
    config: ProviderConfig,
    data: unknown,
    options?: ChatRequestOptions,
): { finishReason: FinishReason; truncated: boolean } {
    const reason = extractFinishReason(data) ?? 'unknown';
    reportFinishReason(config, reason, options);
    return { finishReason: reason, truncated: truncatesOutput(reason) };
}

/** Text volume actually sent, so a measured usage frame can be turned into a
 *  chars-per-token ratio. Reasoning payloads and image parts are included
 *  because they occupy the same window the budget is drawn from. */
function messageTextLength(messages: ChatMessage[]): number {
    let chars = 0;
    for (const m of messages) {
        if (typeof m.content === 'string') chars += m.content.length;
        else if (Array.isArray(m.content)) {
            // Narrow on the discriminator rather than reading both branches:
            // an image part costs roughly a few hundred tokens of vision
            // embedding, which 1500 chars over-estimates on purpose.
            for (const part of m.content) chars += part.type === 'text' ? part.text.length : 1500;
        }
        chars += (m as { tool_calls?: unknown }).tool_calls ? 200 : 0;
    }
    return chars;
}

function reportUsage(
    _config: ProviderConfig,
    data: unknown,
    options?: ChatRequestOptions,
    messages?: ChatMessage[],
): void {
    const usage = extractTokenUsage(data);
    if (!usage) return;
    options?.onUsage?.(usage);
    // Compares the estimate of the tokens with what the provider counted, so that the next estimate is better.
    if (messages?.length && usage.promptTokens > 0) {
        observePromptRatio(usage.promptTokens, messageTextLength(messages));
    }
}

function reportUsageDirect(
    _config: ProviderConfig,
    usage: TokenUsage | undefined,
    options?: ChatRequestOptions,
    /** Needed on the desktop, where `reportUsage` isn't called. */
    messages?: ChatMessage[],
): void {
    if (!usage) return;
    // A missing number would turn the total into NaN, and then the cost limit would never stop a run.
    const promptTokens = Number(usage.promptTokens);
    const completionTokens = Number(usage.completionTokens);
    if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return;
    const safe: TokenUsage = {
        promptTokens,
        completionTokens,
        totalTokens: Number.isFinite(Number(usage.totalTokens))
            ? Number(usage.totalTokens)
            : promptTokens + completionTokens,
    };
    options?.onUsage?.(safe);
    if (messages?.length && usage.promptTokens > 0) {
        observePromptRatio(usage.promptTokens, messageTextLength(messages));
    }
}

/** Providers send the thinking under different names, as text or as a list. */
export function extractReasoning(value: unknown): string {
    return extractReasoningPayload(value);
}

/** Pull public text vs thinking out of chat-completions `content` (string or parts). */
export function splitChatContent(content: unknown): { text: string; reasoning: string } {
    if (typeof content === 'string') {
        const split = extractAndStripThinkBlocks(content);
        return { text: split.visible, reasoning: split.leaked };
    }
    if (!Array.isArray(content)) return { text: '', reasoning: '' };
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const part of content) {
        if (typeof part === 'string') {
            texts.push(part);
            continue;
        }
        if (!part || typeof part !== 'object') continue;
        const block = part as { type?: string; thought?: boolean; thinking?: string; text?: string };
        const type = String(block.type || '');
        if (type === 'thinking' || type === 'reason' || type === 'reasoning' || block.thought === true) {
            const inner = block.thinking || block.text || '';
            if (inner.trim()) thoughts.push(inner);
            continue;
        }
        if (typeof block.text === 'string' && block.text) texts.push(block.text);
    }
    const stripped = extractAndStripThinkBlocks(texts.join('\n'));
    return {
        text: stripped.visible,
        reasoning: [...thoughts, stripped.leaked].filter(Boolean).join('\n'),
    };
}

function deltaReasoning(delta: WireChatMessage | undefined): string {
    const fromField = extractReasoningFields(delta);
    if (!Array.isArray(delta?.content)) return fromField;
    let fromParts = '';
    for (const part of delta.content) {
        if (!part || typeof part !== 'object') continue;
        const block = part as { type?: string; thought?: boolean; thinking?: string; text?: string };
        const type = String(block.type || '');
        if (type === 'thinking' || type === 'reason' || type === 'reasoning' || block.thought === true) {
            const inner = block.thinking ?? block.text ?? '';
            if (typeof inner === 'string') fromParts += inner;
        }
    }
    if (!fromField) return fromParts;
    if (!fromParts) return fromField;
    return `${fromField}${fromParts}`;
}

function deltaVisibleText(delta: { content?: unknown } | undefined): string {
    if (typeof delta?.content === 'string') return delta.content;
    if (!Array.isArray(delta?.content)) return '';
    let out = '';
    for (const part of delta.content) {
        if (typeof part === 'string') {
            out += part;
            continue;
        }
        if (!part || typeof part !== 'object') continue;
        const block = part as { type?: string; thought?: boolean; text?: string };
        const type = String(block.type || '');
        if (type === 'thinking' || type === 'reason' || type === 'reasoning' || block.thought === true) continue;
        if (typeof block.text === 'string') out += block.text;
    }
    return out;
}

/** A part that the provider hides is shown as a mark. */
export function extractMessagesThinking(content: unknown): string {
    if (!Array.isArray(content)) return '';
    const parts: string[] = [];
    for (const block of content) {
        if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            parts.push(block.thinking.trim());
        } else if (block?.type === 'redacted_thinking') {
            parts.push('[Thinking redacted by provider]');
        }
    }
    return parts.join('\n');
}

/** The full text or the summary. Some gateways send only one. */
export function extractResponsesReasoning(output: unknown): string {
    if (!Array.isArray(output)) return '';
    const parts: string[] = [];
    for (const item of output) {
        if (item?.type !== 'reasoning') continue;
        if (Array.isArray(item.content)) {
            for (const block of item.content) {
                if (block?.type === 'output_text' && typeof block.text === 'string') parts.push(block.text);
            }
        }
        if (Array.isArray(item.summary)) {
            for (const block of item.summary) {
                if (block?.type === 'summary_text' && typeof block.text === 'string') parts.push(block.text);
            }
        }
    }
    return parts.join('\n');
}

/**
 * Reads the text and the thinking from a provider's answer, for all four formats. `statedReasoning` is what the proxy
 * already found.
 */
export const readWireBody = (
    format: ProviderConfig['apiFormat'],
    data: WireBody,
    statedReasoning?: string,
): { text: string; reasoning: string } => {
    const stated = statedReasoning || '';
    if (format === 'messages') {
        const rawText = Array.isArray(data.content)
            ? data.content.filter((block: { type?: unknown; text?: unknown } | null) => block?.type === 'text').map((block: { text?: unknown }) => block.text).join('\n')
            : data.text || '';
        const stripped = extractAndStripThinkBlocks(rawText);
        const rawThinking = stated || extractMessagesThinking(data.content);
        const reasoning = [rawThinking, stripped.leaked].filter(Boolean).join('\n\n');
        return { text: stripped.visible, reasoning };
    }
    if (format === 'responses') {
        const stripped = extractAndStripThinkBlocks(data.output_text || '');
        const rawThinking = stated || extractResponsesReasoning(data.output);
        const reasoning = [rawThinking, stripped.leaked].filter(Boolean).join('\n\n');
        return { text: stripped.visible, reasoning };
    }
    if (format === 'google') {
        const parsed = parseGeminiResponse(data);
        const stripped = extractAndStripThinkBlocks(parsed.text);
        const rawThinking = stated || parsed.reasoning;
        const reasoning = [rawThinking, stripped.leaked].filter(Boolean).join('\n\n');
        return { text: stripped.visible, reasoning };
    }
    // The proxy found no thinking. The answer can be a list of parts or have the thinking inside.
    const message = data.choices?.[0]?.message || {};
    const split = splitChatContent(message.content);
    const nativeReasoning = stated || extractReasoningFields(message);
    return {
        text: split.text,
        reasoning: mergeReasoningParts([nativeReasoning, split.reasoning], '\n\n'),
    };
};

/**
 * Only the dev server has this path. The phone app also runs on "localhost", but there the path doesn't exist. Tests
 * use it on purpose.
 */
export function usesDevProviderProxy(): boolean {
    // Outside of Vite there is no `env`.
    return Boolean(import.meta.env?.DEV)
        && typeof window !== 'undefined'
        && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
}

/**
 * Normalizes base URLs by stripping trailing slashes and format-specific endpoint suffixes.
 * This ensures that pasting full endpoint URLs (e.g. ending in /chat/completions) works properly.
 */
export function normalizeBaseUrl(url: string, _format?: string): string {
    let clean = (url || '').trim().replace(/\/+$/, '');
    if (!clean) return '';

    for (const suffix of ['/chat/completions', '/messages', '/responses']) {
        if (clean.endsWith(suffix)) {
            clean = clean.substring(0, clean.length - suffix.length);
            break;
        }
    }
    return clean;
}

/** The library must not retry by itself, or each of our tries would become several. */
function createOpenAIClient(config: ProviderConfig): OpenAI {
    return new OpenAI({
        apiKey: config.apiKey?.trim() || 'not-needed',
        baseURL: normalizeBaseUrl(config.baseUrl, config.apiFormat),
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    });
}

/** The shape when the provider supports it, else plain JSON, else nothing. */
const buildJsonResponseFormat = (
    config: ProviderConfig,
    options?: ChatRequestOptions,
): Record<string, unknown> | undefined => {
    if (options?.jsonSchema?.schema && detectWireCapabilities(config).jsonSchema) {
        return {
            type: 'json_schema',
            json_schema: {
                name: options.jsonSchema.name || 'august_json',
                // Non-strict on purpose: optional fields stay optional and
                // the zod schema at the analysis boundary remains the real
                // validator. Strict mode would require all-keys rewrites.
                strict: false,
                schema: options.jsonSchema.schema,
            },
        };
    }
    if (options?.jsonMode) return { type: 'json_object' };
    return undefined;
};

/** Capability decision for the OUT-of-process transports (Electron bridge +
 *  dev proxy, which build the body themselves): resolve the jsonSchema class
 *  here so those transports only ever see a schema the config supports. */
const resolveWireJsonSchema = (
    config: ProviderConfig,
    options?: ChatRequestOptions,
): ChatRequestOptions['jsonSchema'] =>
    options?.jsonSchema?.schema && detectWireCapabilities(config).jsonSchema ? options.jsonSchema : undefined;

/** First degrade step under a 400/422: json_schema falls back to
 *  json_object (when it was also requested), anything else is removed. */
const degradeResponseFormatOnce = (params: Record<string, unknown>, jsonMode?: boolean): void => {
    const rf = params.response_format as { type?: string } | undefined;
    if (rf?.type === 'json_schema' && jsonMode) params.response_format = { type: 'json_object' };
    else delete params.response_format;
};

/**
 * The requests to try one after the other when a provider refuses the first: with the JSON shape, with plain JSON,
 * without either, and without tools.
 */
const buildDegradeLadder = (
    params: Record<string, unknown>,
    options?: ChatRequestOptions,
): Record<string, unknown>[] => {
    const steps: Record<string, unknown>[] = [{ ...params }];
    const tail = (): Record<string, unknown> => steps[steps.length - 1];

    // Two steps with the same content are one request.
    const pushIfDifferent = (candidate: Record<string, unknown>): void => {
        if (JSON.stringify(candidate) !== JSON.stringify(tail())) steps.push(candidate);
    };

    // Each step is a copy of the one before, with one thing less.
    if (options?.jsonMode || options?.jsonSchema) {
        // json_schema falls back to json_object; anything else is removed.
        const softened = { ...tail() };
        degradeResponseFormatOnce(softened, options.jsonMode);
        pushIfDifferent(softened);

        // Then `response_format` goes entirely.
        const unformatted = { ...tail() };
        if (unformatted.response_format !== undefined) {
            delete unformatted.response_format;
            pushIfDifferent(unformatted);
        }
    }

    const withoutSideChannel = { ...tail() };
    if (withoutSideChannel.include_reasoning !== undefined) {
        delete withoutSideChannel.include_reasoning;
        pushIfDifferent(withoutSideChannel);
    }

    const withoutTemp = { ...tail() };
    if (withoutTemp.temperature !== undefined && (withoutTemp.reasoning || withoutTemp.thinking || withoutTemp.reasoning_effort)) {
        delete withoutTemp.temperature;
        pushIfDifferent(withoutTemp);
    }

    // Last, without tools.
    const toolless = { ...tail() };
    if (toolless.tools !== undefined) {
        delete toolless.tools;
        delete toolless.tool_choice;
        pushIfDifferent(toolless);
    }
    return steps;
};

/** Abort a request if it exceeds this wall-clock duration (per attempt). */
const REQUEST_TIMEOUT_MS = PROVIDER_REQUEST_TIMEOUT_MS;

// In a stream the thinking comes first, so it may take longer.
const STREAM_TIMEOUT_MS = PROVIDER_STREAM_TIMEOUT_MS;

/** The caller's stop and the time limit together. Each try gets the full time. */
function withTimeoutSignal(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function withStreamTimeoutSignal(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(STREAM_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/** Resolve effective max output tokens, honoring per-model `maxOutputTokens` override. */
export function resolveEffectiveMaxTokens(config: ProviderConfig, requested?: number): number {
    const overrideMax = resolveModelOverride(config)?.maxOutputTokens;
    if (typeof overrideMax === 'number' && Number.isFinite(overrideMax) && overrideMax > 0) {
        if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
            return Math.min(Math.floor(requested), Math.floor(overrideMax));
        }
        return Math.floor(overrideMax);
    }
    return requested ?? 4096;
}

/** Current Claude models think inside max_tokens, so every call site's
 *  answer-sized ceiling is raised here, once, for all three transports. The
 *  trader's own `maxOutputTokens` still wins. */
const withOutputRoom = (config: ProviderConfig, options?: ChatRequestOptions): ChatRequestOptions | undefined => {
    if (config.apiFormat !== 'messages') return options;
    const ceiling = claudeOutputCeiling(config.selectedModel, config.name, options?.maxTokens, options?.reasoningEffort);
    return ceiling === options?.maxTokens ? options : { ...options, maxTokens: resolveEffectiveMaxTokens(config, ceiling) };
};

async function chatCompletionsTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<ChatTurnResult> {
    const client = createOpenAIClient(config);
    const cacheTargets = resolveCacheTargets({
        apiFormat: config.apiFormat,
        modelId: config.selectedModel,
        baseUrl: config.baseUrl,
    });
    const preparedMessages = applyGatewayChatCompletionsCache(
        reasoningPreambleMessages(config, messages, options),
        cacheTargets,
    );
    const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
        model: config.selectedModel,
        messages: preparedMessages as unknown as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
        max_tokens: resolveEffectiveMaxTokens(config, options?.maxTokens),
        temperature: options?.temperature ?? 0.7,
    };
    const rf = buildJsonResponseFormat(config, options);
    if (rf) (params as unknown as Record<string, unknown>).response_format = rf;
    if (options?.tools?.length) {
        (params as unknown as Record<string, unknown>).tools = options.tools;
        (params as unknown as Record<string, unknown>).tool_choice = options.toolChoice ?? 'auto';
    }
    requestReasoningSideChannel(config, params, options?.reasoningEffort);
    applyReasoningToChatParams(config, params as unknown as Record<string, unknown>, options);
    dropUnsupportedClaudeParams(params as unknown as Record<string, unknown>);
    // Only a refused request (400 or 422) moves on to the next step. Other errors go to `withRetry`.
    const ladder = buildDegradeLadder(params as unknown as Record<string, unknown>, options);
    let response: OpenAI.Chat.Completions.ChatCompletion | undefined;
    let refusal: unknown;
    for (const body of ladder) {
        try {
            response = await client.chat.completions.create(body as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming, { signal: withTimeoutSignal(options?.signal) });
            break;
        } catch (error) {
            if (statusOf(error) !== 400 && statusOf(error) !== 422) throw error;
            refusal = error;
        }
    }
    if (!response) throw refusal ?? new Error('Provider request failed');
    const message = response.choices[0]?.message as WireChatMessage | undefined;
    const splitContent = splitChatContent(message?.content);
    const nativeReasoning = extractReasoningFields(message ?? {});
    const reasoning = mergeReasoningParts([nativeReasoning, splitContent.reasoning], '\n');
    const content = splitContent.text;
    if (!content && !reasoning && !message?.tool_calls?.length && options?.jsonMode) {
        return chatCompletionsTurn(config, messages, { ...options, jsonMode: false, jsonSchema: undefined });
    }
    if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
    reportUsage(config, response, options, messages);
    const toolCalls = (message?.tool_calls || []).map((tc: { id?: string; function?: { name?: unknown; arguments?: string } } | null, i: number) => {
        let args: Record<string, unknown>;
        try {
            args = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
            args = { raw: tc?.function?.arguments || '', _invalidJsonRaw: tc?.function?.arguments || '' };
        }
        return {
            id: tc?.id || `call_${i}`,
            name: String(tc?.function?.name || ''),
            arguments: args && typeof args === 'object' ? args : {},
        };
    }).filter((c: { name: string }) => c.name);
    const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: typeof content === 'string' ? content : (content ?? ''),
        ...(message?.tool_calls?.length ? { tool_calls: message.tool_calls as ChatMessage['tool_calls'] } : {}), // echoed verbatim
    };
    const finish = observeFinishReason(config, response, options);
    return {
        text: typeof content === 'string' ? content : '',
        reasoning: reasoning.trim(),
        toolCalls,
        assistantMessage,
        ...finish,
    };
}

async function chatCompletionsCall(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<string> {
    const turn = await chatCompletionsTurn(config, messages, options);
    return turn.text;
}

async function* chatCompletionsStream(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    const client = createOpenAIClient(config);
    const streamCacheTargets = resolveCacheTargets({
        apiFormat: config.apiFormat,
        modelId: config.selectedModel,
        baseUrl: config.baseUrl,
    });
    const streamPreparedMessages = applyGatewayChatCompletionsCache(
        reasoningPreambleMessages(config, messages, options),
        streamCacheTargets,
    );
    const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
        model: config.selectedModel,
        messages: streamPreparedMessages as unknown as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
        max_tokens: resolveEffectiveMaxTokens(config, options?.maxTokens),
        temperature: options?.temperature ?? 0.7,
        stream: true,
        stream_options: { include_usage: true },
    };
    const streamRf = buildJsonResponseFormat(config, options);
    if (streamRf) (params as unknown as Record<string, unknown>).response_format = streamRf;
    if (options?.tools?.length) {
        (params as unknown as Record<string, unknown>).tools = options.tools;
        (params as unknown as Record<string, unknown>).tool_choice = options.toolChoice ?? 'auto';
    }
    requestReasoningSideChannel(config, params, options?.reasoningEffort);
    applyReasoningToChatParams(config, params as unknown as Record<string, unknown>, options);
    dropUnsupportedClaudeParams(params as unknown as Record<string, unknown>);
    let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
    try {
        stream = await client.chat.completions.create(params, { signal: withStreamTimeoutSignal(options?.signal) });
    } catch (error) {
        if (statusOf(error) !== 400 && statusOf(error) !== 422) throw error;
        let activeParams: Record<string, unknown> = { ...params };
        let opened: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> | undefined;
        let lastErr: unknown = error;
        const tryParams = async (candidate: Record<string, unknown>): Promise<boolean> => {
            try {
                opened = await client.chat.completions.create(candidate as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, { signal: withStreamTimeoutSignal(options?.signal) }) as unknown as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
                activeParams = candidate;
                return true;
            } catch (err) {
                lastErr = err;
                if (statusOf(err) !== 400 && statusOf(err) !== 422) throw err;
                return false;
            }
        };
        if ((options?.jsonMode || options?.jsonSchema) && activeParams.response_format) {
            const softened = { ...activeParams };
            degradeResponseFormatOnce(softened, options?.jsonMode);
            if (!(await tryParams(softened)) && softened.response_format !== undefined) {
                const noRf = { ...softened };
                delete noRf.response_format;
                await tryParams(noRf);
            }
        }
        if (!opened && activeParams.stream_options) {
            const noStreamOpts = { ...activeParams };
            delete noStreamOpts.stream_options;
            await tryParams(noStreamOpts);
        }
        if (!opened && activeParams.include_reasoning !== undefined) {
            const noSide = { ...activeParams };
            delete noSide.include_reasoning;
            await tryParams(noSide);
        }
        if (!opened && activeParams.temperature !== undefined && (activeParams.reasoning || activeParams.thinking || activeParams.reasoning_effort)) {
            const noTemp = { ...activeParams };
            delete noTemp.temperature;
            await tryParams(noTemp);
        }
        if (!opened) throw lastErr;
        stream = opened;
    }
    const gate = createThinkingStreamGate();
    const toolBuf = new StreamToolCallBuffer();
    // Only the last piece says why the model stopped. A stream that breaks off never does.
    let streamFinish: FinishReason | undefined;
    for await (const chunk of stream) {
        reportUsage(config, chunk, options, messages);
        const chunkReason = normalizeFinishReason(chunk.choices?.[0]?.finish_reason);
        if (chunk.choices?.[0]?.finish_reason) streamFinish = chunkReason;
        const choice = chunk.choices?.[0] as WireChatChoice | undefined;
        const delta = choice?.delta;
        const bufferedMessage = choice?.message;
        if (bufferedMessage && !delta) {
            const buffered = readWireBody('chat_completions', chunk);
            if (buffered.reasoning) options?.onReasoning?.(buffered.reasoning);
            toolBuf.push({ tool_calls: bufferedMessage.tool_calls });
            const gated = gate.push(buffered.text);
            if (gated.orphanClose) options?.onOrphanThinkClose?.();
            if (gated.thinking.length > 0) options?.onReasoning?.(gated.thinking);
            if (gated.visible) yield gated.visible;
            continue;
        }
        const readyCalls = toolBuf.push(delta);
        for (const ready of readyCalls) options?.onStreamToolCallReady?.(ready);
        const reasoning = deltaReasoning(delta);
        if (reasoning.length > 0) options?.onReasoning?.(reasoning);
        const gated = gate.push(deltaVisibleText(delta));
        if (gated.orphanClose) options?.onOrphanThinkClose?.();
        if (gated.thinking.length > 0) options?.onReasoning?.(gated.thinking);
        if (gated.visible) yield gated.visible;
    }
    const flushed = gate.flush();
    if (flushed.thinking.length > 0) options?.onReasoning?.(flushed.thinking);
    if (flushed.visible) yield flushed.visible;
    toolBuf.finish(options);
    reportFinishReason(config, streamFinish ?? 'unknown', options);
}

async function messagesTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<ChatTurnResult> {
    const { body, audit } = buildAnthropicRequest(config, messages, options, resolveEffectiveMaxTokens(config, options?.maxTokens));
    options?.onWireAudit?.(audit);
    const url = `${normalizeBaseUrl(config.baseUrl, 'messages')}/messages`;
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': config.apiKey,
            'anthropic-version': ANTHROPIC_API_VERSION,
            'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify(body),
        signal: options?.signal,
    });

    if (!response.ok) {
        const status = response.status;
        // The provider's own words, because "access denied" alone doesn't help.
        const providerMessage = sanitizeProviderText(extractProviderErrorMessage(await response.text()));
        const err = new Error(providerMessage
            ? `${config.name || 'Provider'} (${status}): ${providerMessage}`
            : `${config.name || 'Provider'} request failed (${status}).`);
        (err as ProviderError).status = status; // Preserve for retry/quota classification
        (err as ProviderError).providerMessage = providerMessage;
        throw err;
    }

    const data = await response.json();
    const thinking = extractMessagesThinking(data.content);
    if (thinking) options?.onReasoning?.(thinking);
    reportUsage(config, data, options, messages);
    // Anthropic reports the ceiling as stop_reason:'max_tokens' on a 200 with
    // a well-formed body, so nothing downstream could tell it from an answer.
    const finish = observeFinishReason(config, data, options);
    const text: string = Array.isArray(data.content)
        ? data.content
            .filter((block: { type?: unknown }) => block.type === 'text')
            .map((block: { text?: unknown }) => block.text)
            .join('\n')
        : data.text || JSON.stringify(data);
    const { toolCalls, assistantFields } = readAnthropicToolCalls(data);
    return {
        text,
        reasoning: thinking,
        toolCalls,
        assistantMessage: { role: 'assistant', content: text, ...assistantFields },
        ...finish,
    };
}

async function responsesCall(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<string> {
    const url = `${normalizeBaseUrl(config.baseUrl, 'responses')}/responses`;
    const instructions = joinSystemMessages(messages) || undefined;
    const reasoningPatch = buildReasoningPatch(config, options?.reasoningEffort ?? 'auto');
    options?.onWireAudit?.(reasoningPatch.audit);
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
            model: config.selectedModel,
            input: toResponsesInput(messages),
            ...(instructions ? { instructions } : {}),
            max_output_tokens: resolveEffectiveMaxTokens(config, options?.maxTokens),
            ...(reasoningPatch.patch.reasoning ? {} : { temperature: options?.temperature ?? 0.7 }),
            ...reasoningPatch.patch,
        }),
        signal: options?.signal,
    });

    if (!response.ok) {
        const errorText = await response.text();
        const status = response.status;
        const providerMessage = sanitizeProviderText(extractProviderErrorMessage(errorText));
        const err = new Error(providerMessage
            ? `${config.name || 'Provider'} (${status}): ${providerMessage}`
            : `${config.name || 'Provider'} request failed (${status}).`);
        (err as ProviderError).status = status; // Preserve for retry/quota classification
        (err as ProviderError).providerMessage = providerMessage;
        throw err;
    }

    const data = await response.json();
    const reasoning = extractResponsesReasoning(data.output);
    if (reasoning) options?.onReasoning?.(reasoning);
    reportUsage(config, data, options, messages);
    // A cut answer has the status `incomplete` and looks like a success otherwise.
    observeFinishReason(config, data, options);
    if (data.output && Array.isArray(data.output)) {
        const texts: string[] = [];
        for (const item of data.output) {
            if (item.type === 'message' && item.content) {
                for (const block of item.content) {
                    if (block.type === 'output_text') {
                        texts.push(block.text);
                    }
                }
            }
        }
        if (texts.length > 0) return texts.join('\n');
    }
    if (data.output_text) return data.output_text;
    return JSON.stringify(data);
}

async function googleCall(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<string> {
    const base = normalizeBaseUrl(config.baseUrl, config.apiFormat);
    const key = (config.apiKey || '').trim();
    const url = googleGenerateUrl(base, config.selectedModel, key, false);
    const geminiThinking = geminiThinkingParams(
        options?.jsonMode,
        config.selectedModel,
        options?.reasoningEffort,
        options?.maxTokens,
    );
    // Reports what was really sent, because other parts learn from it.
    options?.onWireAudit?.(geminiThinking
        ? {
            route: 'gemini-thinking',
            effort: options?.reasoningEffort ?? 'auto',
            applied: true,
            reason: `thinkingConfig.thinkingBudget=${geminiThinking.thinkingBudget}`,
        }
        : {
            route: 'none',
            effort: options?.reasoningEffort ?? 'auto',
            applied: false,
            reason: options?.jsonMode
                ? 'google generateContent: JSON mode sends no thinkingConfig'
                : (options?.reasoningEffort === 'off'
                    ? 'google generateContent: effort=off suppresses thinkingConfig'
                    : 'google generateContent: no thinkingConfig for this model'),
        });
    const body = chatMessagesToGemini(messages, {
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
        jsonMode: options?.jsonMode,
        model: config.selectedModel,
        reasoningEffort: options?.reasoningEffort,
    });
    // Canonical thinking decision from the shared policy module (the codec's
    // inline copy is behaviorally identical; applying the policy here means
    // every transport's Gemini thinkingConfig provably comes from one source).
    if (geminiThinking) body.generationConfig.thinkingConfig = geminiThinking;
    else delete body.generationConfig.thinkingConfig;
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key,
        },
        body: JSON.stringify(body),
        signal: options?.signal,
    });
    if (!response.ok) {
        const status = response.status;
        const providerMessage = sanitizeProviderText(extractProviderErrorMessage(await response.text()));
        const err = new Error(providerMessage
            ? `${config.name || 'Provider'} (${status}): ${providerMessage}`
            : `${config.name || 'Provider'} request failed (${status}).`);
        (err as { status?: number }).status = status;
        (err as { providerMessage?: string }).providerMessage = providerMessage;
        throw err;
    }
    const data = await response.json();
    const parsed = parseGeminiResponse(data);
    if (parsed.reasoning) options?.onReasoning?.(parsed.reasoning);
    reportUsage(config, data, options, messages);
    // A cut answer looks complete otherwise.
    observeFinishReason(config, data, options);
    return parsed.text;
}

function assertHasKey(config: ProviderConfig): void {
    assertValidProviderUrl(config.baseUrl);
}

/**
 * Turns an error into a message for the trader. The raw text goes to the log only, because it can hold addresses and
 * the request. The status stays readable, and a stop is passed on as it is.
 */
/**
 * The provider's own reason from its answer. It never holds our key. Reads the known JSON shapes first, then the plain
 * text.
 */
function extractProviderErrorMessage(bodyText: string): string {
    const text = (bodyText || '').trim();
    if (!text) return '';
    try {
        const data = JSON.parse(text) as Record<string, unknown>;
        const errObj: unknown = data.error;
        const candidates: unknown[] = [
            errObj && typeof errObj === 'object' ? (errObj as Record<string, unknown>).message : errObj,
            data.message,
            data.detail,
            data.error,
        ];
        for (const c of candidates) {
            if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 400);
        }
    } catch { /* The text itself is the message. */ }
    return text.slice(0, 300);
}

/** Strip URLs, key-like tokens, and key prefixes before surfacing any
 *  provider text. */
function sanitizeProviderText(text: string): string {
    return (text || '')
        .replace(/https?:\/\/\S+/g, '[url]')
        .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, '***')
        .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***')
        .slice(0, 300);
}

/**
 * Node hides the real reason, such as "getaddrinfo ENOTFOUND api.example.com", inside `cause`. Goes four levels deep at
 * most.
 */
function errorCauseChain(error: unknown): string {
    const parts: string[] = [];
    let cause = (error as { cause?: unknown })?.cause;
    for (let depth = 0; cause && depth < 4; depth++) {
        const c = cause as { message?: string; code?: string };
        const message = sanitizeProviderText((c?.message || '').trim());
        const code = typeof c?.code === 'string' ? c.code.trim() : '';
        const piece = code && message ? `${code}: ${message}` : (code || message);
        if (piece && !parts.includes(piece)) parts.push(piece);
        cause = (cause as { cause?: unknown })?.cause;
    }
    return parts.join(' · ');
}

function toFriendlyProviderError(error: unknown, providerName: string): unknown {
    const err = error as { name?: string; code?: string; status?: number; message?: string };

    // A stop is passed on as it is.
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError') {
        return error;
    }

    const name = providerName || 'Provider';
    const status = typeof err?.status === 'number' ? err.status : undefined;

    // The provider's own message goes first. The sentences below are for when there is none.
    const real = typeof (err as { providerMessage?: unknown }).providerMessage === 'string'
        ? ((err as { providerMessage?: string }).providerMessage || '').trim()
        : '';
    if (real) {
        const wrapped = new Error(`${name} (HTTP ${status ?? '—'}): ${real}`);
        if (status !== undefined) (wrapped as ProviderError).status = status;
        return wrapped;
    }

    // On some paths the provider's message is in `err.message`.
    const fromMessage = sanitizeProviderText((err?.message || '').trim());
    // "HTTP 400" is the status echoing itself, not a reason.
    const statusEcho = status !== undefined
        && new RegExp(`^https?\\s*${status}$`, 'i').test(fromMessage);
    const messageIsGeneric = !fromMessage
        || statusEcho
        || /request failed/i.test(fromMessage);
    // Added to the message, never instead of it.
    const causeDetail = errorCauseChain(err);
    // What the wire ACTUALLY said, in one string: the provider's own text
    // (when it said anything) plus the cause underneath it. This is the fact;
    // the sentences below are the advice.
    const detail = [messageIsGeneric ? '' : fromMessage, causeDetail].filter(Boolean).join(' · ');

    let friendly: string;
    // Each sentence names the status and what to do.
    if (status === 401) {
        friendly = messageIsGeneric ? `${name} (HTTP 401): invalid API key. Check your provider settings.`
            : `${name} (HTTP 401): ${fromMessage}`;
    } else if (status === 403) {
        friendly = messageIsGeneric ? `${name} (HTTP 403): access denied. Your API key may lack permissions or credits.`
            : `${name} (HTTP 403): ${fromMessage}`;
    } else if (status === 429) {
        friendly = messageIsGeneric ? `${name} (HTTP 429): rate limit or quota reached. Please wait and try again.`
            : `${name} (HTTP 429): ${fromMessage}`;
    } else if (status === 404) {
        friendly = messageIsGeneric ? `${name} (HTTP 404): model or endpoint not found. Check the base URL and model id.`
            : `${name} (HTTP 404): ${fromMessage}`;
    } else if (status && status >= 500) {
        friendly = messageIsGeneric ? `${name} (HTTP ${status}): server error. Try again later.`
            : `${name} (HTTP ${status}): ${fromMessage}`;
    } else if (status) {
        friendly = messageIsGeneric ? `${name}: request failed (${status}).`
            : `${name} (HTTP ${status}): ${fromMessage}`;
    } else {
        const rawMessage = (err?.message || '').trim();
        const raw = rawMessage.toLowerCase();
        if (raw.includes('desktop provider bridge')) {
            friendly = 'Desktop provider bridge is not loaded. Fully quit and restart the Electron app.';
        } else if (raw.includes('aborted') || raw.includes('timed out') || raw.includes('timeout')) {
            // The desktop app reports a request that took too long this way.
            friendly = detail
                ? `${name}: ${detail} — request timed out. The provider may be overloaded — try again shortly.`
                : `${name}: request timed out. The provider may be overloaded — try again shortly.`;
        } else if (raw.includes('fetch') || raw.includes('network') || raw.includes('econnrefused') || raw.includes('enotfound') || raw.includes('failed to connect') || raw.includes('certificate') || raw.includes('tls')) {
            // What went wrong first, then the advice.
            friendly = detail
                ? `${name}: ${detail} — could not reach the server. Check the base URL and your connection.`
                : `${name}: could not reach the server. Check the base URL and your connection.`;
        } else if (rawMessage && rawMessage.toLowerCase() !== 'provider request failed.') {
            // Sanitize the raw SDK text before surfacing it: it can embed the
            // provider base URL and response-body excerpts (which may echo the
            // user's prompt). Same rules as sanitizeProviderText.
            const sanitized = sanitizeProviderText(rawMessage);
            friendly = causeDetail ? `${name}: ${sanitized} · ${causeDetail}` : `${name}: ${sanitized}`;
        } else {
            friendly = causeDetail ? `${name}: ${causeDetail}` : `${name}: request failed.`;
        }
    }

    console.warn(`[GenericProviderService] ${name} request failed with status ${status ?? 'unknown'}`);
    const wrapped = new Error(friendly);
    if (status !== undefined) {
        (wrapped as ProviderError).status = status;
    }
    return wrapped;
}

function parseProviderErrorBody(raw: string): string {
    try {
        const parsed = JSON.parse(raw) as {
            error?: { message?: unknown; error?: { message?: unknown } };
            message?: unknown;
            detail?: unknown;
        } | null;
        const message = parsed?.error?.message || parsed?.error?.error?.message || parsed?.message || parsed?.detail;
        return typeof message === 'string' ? message.trim().slice(0, 300) : '';
    } catch {
        return raw.replace(/\s+/g, ' ').trim().slice(0, 300);
    }
}

type StringTransport = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
) => Promise<string>;

/** The other three transports carry no per-attempt cap of their own; the
 *  wrapper gives them the one budget the whole file stands behind. */
const withRequestTimeout = (call: StringTransport): StringTransport =>
    (config, messages, options) => call(config, messages, { ...options, signal: withTimeoutSignal(options?.signal) });

/** Which function handles each format. A new format is added here. */
const STRING_TRANSPORTS: Record<ProviderConfig['apiFormat'], StringTransport> = {
    chat_completions: chatCompletionsCall,
    messages: withRequestTimeout(async (config, messages, options) => (await messagesTurn(config, messages, options)).text),
    responses: withRequestTimeout(responsesCall),
    google: withRequestTimeout(googleCall),
    local_cli: (config) => localCliWebFallbackTransport(config),
};

export const stringTransportFor = (format: ProviderConfig['apiFormat']): StringTransport => {
    const call = (STRING_TRANSPORTS as Record<string, StringTransport | undefined>)[format];
    // An empty answer would look like a model with nothing to say.
    if (!call) throw new Error(`Unknown API format: ${format}`);
    return call;
};

/**
 * Send a chat request to any provider, routing to the correct API format.
 */
export async function sendChatRequest(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<string> {
    try {
        return await sendChatRequestOnce(config, messages, options);
    } catch (error) {
        const retry = contextRecoveryMessages(config, messages, options, error);
        if (!retry) throw error;
        return sendChatRequestOnce(config, retry, options);
    }
}

/**
 * When a provider refuses a request for its length, it states the limit. August remembers it, shortens the chat to fit
 * and tries once more.
 */
/**
 * A compacted request that STILL cannot fit is not a retry candidate. Sending
 * it again would burn a turn and return the same provider error; the caller
 * needs a machine-readable refusal carrying the compactor's own notice.
 */
export class ContextFullError extends Error {
    readonly code = 'CONTEXT_FULL' as const;
    readonly stillOver: number;
    readonly ceilingTokens: number;

    constructor(notice: string, stillOver: number, ceilingTokens: number) {
        super(notice);
        this.name = 'ContextFullError';
        this.stillOver = stillOver;
        this.ceilingTokens = ceilingTokens;
    }
}

export function contextRecoveryMessages(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    error: unknown,
): ChatMessage[] | null {
    const message = (error as { message?: unknown })?.message;
    const limit = contextLengthLimitFromError(typeof message === 'string' ? message : '');
    if (!limit) return null;
    recordMeasuredContextWindow(config.id, config.selectedModel, limit);
    const compacted = compactForWire(config, messages, {
        outputReserveTokens: options?.maxTokens,
        windowTokens: limit,
    });
    // Emergency compaction ran and the protected tail alone still exceeds the
    // ceiling. Refuse LOUDLY with the compactor's CONTEXT FULL notice instead
    // of re-sending oversize bytes and losing the turn to an opaque 400.
    if (compacted.stillOver > 0) {
        throw new ContextFullError(compacted.notice, compacted.stillOver, compacted.ceilingTokens);
    }
    if (!compacted.changed) return null;
    if (compacted.notice) options?.onContextCompact?.(compacted.notice);
    return compacted.messages;
}

async function sendChatRequestOnce(
    config: ProviderConfig,
    messages: ChatMessage[],
    callerOptions?: ChatRequestOptions
): Promise<string> {
    assertHasKey(config);
    const options = withOutputRoom(config, callerOptions);
    const effectiveConfig = {
        ...config,
        apiKey: config.apiKey?.trim() || 'not-needed'
    };
    const wireMessages = reasoningPreambleMessages(effectiveConfig, messages, options);
    const startedAt = Date.now();
    try {
        // Retry transient failures (rate limit / network / 5xx) with
        // exponential backoff; each attempt is hard-capped by REQUEST_TIMEOUT_MS.
        const result = await withRetry(
            () => {
                const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
                if (electronAPI?.isElectron && !electronAPI.providerChat) {
                    throw new Error('Desktop provider bridge is not loaded. Fully quit and restart the Electron app.');
                }
                if (electronAPI?.isElectron && electronAPI.providerChat) {
                    const requestId = `provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
                    const cancelRequest = () => {
                        void electronAPI.cancelProviderChat?.(requestId);
                    };
                    options?.signal?.addEventListener('abort', cancelRequest, { once: true });
                    // A stop from before now wouldn't be heard.
                    if (options?.signal?.aborted) cancelRequest();
                    // The desktop path has no time limit of its own.
                    const timeout = window.setTimeout(() => cancelRequest(), REQUEST_TIMEOUT_MS);
                    return electronAPI.providerChat({
                        config: effectiveConfig,
                        messages: wireMessages,
                        requestId,
                        maxTokens: options?.maxTokens,
                        temperature: options?.temperature,
                        reasoningEffort: options?.reasoningEffort,
                        jsonMode: options?.jsonMode,
                        jsonSchema: resolveWireJsonSchema(effectiveConfig, options),
                        tools: options?.tools,
                        toolChoice: options?.toolChoice,
                        reasoningPatch: reasoningPatchFor(effectiveConfig, messages, options),
                    }).then(result => {
                        if (!result.ok) {
                            const error = new Error(result.message || 'Provider request failed.');
                            if (result.status !== undefined) (error as ProviderError).status = result.status;
                            if (result.code !== undefined) (error as ProviderError).code = result.code;
                            throw error;
                        }
                        const stripped = extractAndStripThinkBlocks(result.text || '');
                        const combinedReasoning = mergeReasoningParts([result.reasoning || '', stripped.leaked], '\n\n');
                        if (combinedReasoning) options?.onReasoning?.(combinedReasoning);
                        reportUsageDirect(effectiveConfig, result.usage, options, messages);
                        reportFinishReason(
                            effectiveConfig,
                            normalizeFinishReason(result.finishReason),
                            options,
                        );
                        return stripped.visible;
                    }).finally(() => {
                        window.clearTimeout(timeout);
                        options?.signal?.removeEventListener('abort', cancelRequest);
                    });
                }
                if (usesDevProviderProxy() && effectiveConfig.apiFormat !== 'local_cli') {
                    const patch = reasoningPatchFor(effectiveConfig, messages, options);
                    return fetch(DEV_PROVIDER_PROXY_PATH, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        config: effectiveConfig,
                        messages: wireMessages,
                        maxTokens: options?.maxTokens,
                        temperature: options?.temperature,
                        reasoningEffort: options?.reasoningEffort,
                        jsonMode: options?.jsonMode,
                        jsonSchema: resolveWireJsonSchema(effectiveConfig, options),
                        tools: options?.tools,
                        toolChoice: options?.toolChoice,
                        ...(options?.tools?.length ? { tool_choice: options?.toolChoice ?? 'auto' } : options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
                        reasoningPatch: patch,
                        ...(patch ?? {}),
                    }),
                    // The proxy has no time limit of its own.
                    signal: withTimeoutSignal(options?.signal),
                }).then(async response => {
                        const result = await response.json() as { ok?: boolean; status?: number; body?: string; reasoning?: string; message?: string };
                        if (!response.ok || !result.ok) {
                            const providerBody = result.body ? parseProviderErrorBody(result.body) : '';
                            const error = new Error(result.message || providerBody || `Provider request failed (${result.status || response.status}).`);
                            if (result.status !== undefined) (error as { status?: number }).status = result.status;
                            throw error;
                        }
                        let data: unknown;
                        try {
                            data = result.body ? JSON.parse(result.body) : {};
                        } catch (e) {
                            const message = e instanceof Error ? e.message : 'Unknown JSON parsing error';
                            throw new Error(`Provider proxy returned invalid JSON: ${message}. Body: ${(result.body || '').slice(0, 200)}`, { cause: e });
                        }
                        // The localhost proxy returns `reasoning` for
                        // chat_completions; the shared reader falls back to a
                        // per-format parse so messages/responses thinking
                        // survives the proxy too.
                        const { text, reasoning } = readWireBody(effectiveConfig.apiFormat, data as WireBody, result.reasoning);
                        if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
                        reportUsage(effectiveConfig, data, options, messages);
                        // The proxy hands back the raw provider body, so the
                        // same four-shape extractor covers every format here.
                        observeFinishReason(effectiveConfig, data, options);
                        return text || '';
                    });
                }
                return stringTransportFor(effectiveConfig.apiFormat)(effectiveConfig, wireMessages, options);
            },
            (effectiveConfig.name as ProviderName) || 'Provider',
            retryAttemptsForPolicy(effectiveConfig.retryPolicy),
            options?.signal,
            options?.onRetryAttempt
        );
        recordProviderSuccess(config.id, Date.now() - startedAt);
        return result;
    } catch (error) {
        const err = error as { name?: string; code?: string };
        const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError';
        if (!isAbort) recordProviderError(config.id, error);
        throw toFriendlyProviderError(error, `${effectiveConfig.name} · ${effectiveConfig.selectedModel}`);
    }
}

/** One turn that can call tools, for `chat_completions` and `messages`. The other formats return only text. */
export async function sendChatTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<ChatTurnResult> {
    try {
        return await sendChatTurnOnce(config, messages, options);
    } catch (error) {
        const retry = contextRecoveryMessages(config, messages, options, error);
        if (!retry) throw error;
        return sendChatTurnOnce(config, retry, options);
    }
}

async function sendChatTurnOnce(
    config: ProviderConfig,
    messages: ChatMessage[],
    callerOptions?: ChatRequestOptions
): Promise<ChatTurnResult> {
    assertHasKey(config);
    const options = withOutputRoom(config, callerOptions);
    const effectiveConfig = {
        ...config,
        apiKey: config.apiKey?.trim() || 'not-needed'
    };
    const wireMessages = reasoningPreambleMessages(effectiveConfig, messages, options);
    const startedAt = Date.now();
    try {
        const result = await withRetry(
            async () => {
                const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
                if (electronAPI?.isElectron && electronAPI.providerChat) {
                    const requestId = `provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
                    const cancelRequest = () => {
                        void electronAPI.cancelProviderChat?.(requestId);
                    };
                    options?.signal?.addEventListener('abort', cancelRequest, { once: true });
                    if (options?.signal?.aborted) cancelRequest();
                    const timeout = window.setTimeout(() => cancelRequest(), REQUEST_TIMEOUT_MS);
                    try {
                        const bridge = await electronAPI.providerChat({
                            config: effectiveConfig,
                            messages: wireMessages,
                            requestId,
                            maxTokens: options?.maxTokens,
                            temperature: options?.temperature,
                            reasoningEffort: options?.reasoningEffort,
                            jsonMode: options?.jsonMode,
                            jsonSchema: resolveWireJsonSchema(effectiveConfig, options),
                            tools: options?.tools,
                            toolChoice: options?.toolChoice,
                            reasoningPatch: reasoningPatchFor(effectiveConfig, messages, options),
                        });
                        if (!bridge.ok) {
                            const error = new Error(bridge.message || 'Provider request failed.');
                            if (bridge.status !== undefined) (error as ProviderError).status = bridge.status;
                            if (bridge.code !== undefined) (error as ProviderError).code = bridge.code;
                            throw error;
                        }
                        const stripped = extractAndStripThinkBlocks(bridge.text || '');
                        const combinedReasoning = mergeReasoningParts([bridge.reasoning || '', stripped.leaked], '\n\n');
                        if (combinedReasoning) options?.onReasoning?.(combinedReasoning);
                        reportUsageDirect(effectiveConfig, bridge.usage, options, messages);
                        // The desktop app passes only the reason, not the whole answer.
                        const bridgeFinish = normalizeFinishReason(bridge.finishReason);
                        reportFinishReason(effectiveConfig, bridgeFinish, options);
                        return {
                            text: stripped.visible,
                            reasoning: combinedReasoning,
                            toolCalls: bridge.toolCalls || [],
                            finishReason: bridgeFinish,
                            truncated: truncatesOutput(bridgeFinish),
                            assistantMessage: bridge.assistantMessage
                                ? { ...bridge.assistantMessage, content: stripped.visible }
                                : {
                                    role: 'assistant',
                                    content: stripped.visible,
                                },
                        } satisfies ChatTurnResult;
                    } finally {
                        window.clearTimeout(timeout);
                        options?.signal?.removeEventListener('abort', cancelRequest);
                    }
                }
                if (usesDevProviderProxy() && effectiveConfig.apiFormat !== 'local_cli') {
                    const patch = reasoningPatchFor(effectiveConfig, messages, options);
                    const response = await fetch(DEV_PROVIDER_PROXY_PATH, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            config: effectiveConfig,
                            messages: wireMessages,
                            maxTokens: options?.maxTokens,
                            temperature: options?.temperature,
                            reasoningEffort: options?.reasoningEffort,
                            jsonMode: options?.jsonMode,
                            jsonSchema: resolveWireJsonSchema(effectiveConfig, options),
                            tools: options?.tools,
                            toolChoice: options?.toolChoice,
                            ...(options?.tools?.length ? { tool_choice: options?.toolChoice ?? 'auto' } : options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
                            reasoningPatch: patch,
                            ...(patch ?? {}),
                        }),
                        // The longer limit for streams.
                        signal: withStreamTimeoutSignal(options?.signal),
                    });
                    const result = await response.json() as { ok?: boolean; status?: number; body?: string; reasoning?: string; message?: string };
                    if (!response.ok || !result.ok) {
                        const providerBody = result.body ? parseProviderErrorBody(result.body) : '';
                        const error = new Error(result.message || providerBody || `Provider request failed (${result.status || response.status}).`);
                        if (result.status !== undefined) (error as { status?: number }).status = result.status;
                        throw error;
                    }
                    type ProxyToolCallShape = { id?: string; type?: 'function'; function?: { name?: string; arguments?: string } };
                    let data: {
                        choices?: Array<{
                            message?: {
                                content?: unknown;
                                reasoning_content?: unknown;
                                reasoning?: unknown;
                                tool_calls?: ProxyToolCallShape[];
                            };
                        }>;
                    };
                    try {
                        data = result.body ? JSON.parse(result.body) : {};
                    } catch (e) {
                        const message = e instanceof Error ? e.message : 'Unknown JSON parsing error';
                        throw new Error(`Provider proxy returned invalid JSON: ${message}. Body: ${(result.body || '').slice(0, 200)}`, { cause: e });
                    }
                    if (effectiveConfig.apiFormat === 'chat_completions') {
                        const message = data.choices?.[0]?.message || {};
                        const splitContent = readWireBody('chat_completions', data, result.reasoning);
                        const reasoning = splitContent.reasoning;
                        if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
                        reportUsage(effectiveConfig, data, options, messages);
                        const toolCalls = (message.tool_calls || []).map((tc, i: number) => {
                            let args: Record<string, unknown>;
                            try {
                                args = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
                            } catch {
                                args = { raw: tc?.function?.arguments || '' };
                            }
                            return {
                                id: tc?.id || `call_${i}`,
                                name: String(tc?.function?.name || ''),
                                arguments: args && typeof args === 'object' ? args : {},
                            };
                        }).filter(c => c.name);
                        const rawToolCalls = message.tool_calls
                            ?.filter((tc): tc is { id: string; type?: 'function'; function: { name: string; arguments: string } } =>
                                typeof tc?.id === 'string' && typeof tc?.function?.name === 'string')
                            .map(tc => ({ id: tc.id, type: 'function' as const, function: { name: tc.function.name, arguments: tc.function.arguments ?? '{}' } }));
                        return {
                            text: splitContent.text || '',
                            reasoning: reasoning.trim(),
                            toolCalls,
                            ...observeFinishReason(effectiveConfig, data, options),
                            assistantMessage: {
                                role: 'assistant',
                                content: splitContent.text || '',
                                ...(rawToolCalls?.length ? { tool_calls: rawToolCalls } : {}),
                            },
                        } satisfies ChatTurnResult;
                    }
                    // Only `messages` has tool calls here.
                    const { text, reasoning } = readWireBody(effectiveConfig.apiFormat, data, result.reasoning);
                    if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
                    reportUsage(effectiveConfig, data, options, messages);
                    const { toolCalls, assistantFields } = effectiveConfig.apiFormat === 'messages'
                        ? readAnthropicToolCalls(data)
                        : { toolCalls: [], assistantFields: {} };
                    return {
                        text: text || '',
                        reasoning: reasoning.trim(),
                        toolCalls,
                        ...observeFinishReason(effectiveConfig, data, options),
                        assistantMessage: { role: 'assistant', content: text || '', ...assistantFields },
                    } satisfies ChatTurnResult;
                }
                if (effectiveConfig.apiFormat === 'chat_completions') {
                    return chatCompletionsTurn(effectiveConfig, messages, options);
                }
                if (effectiveConfig.apiFormat === 'messages') {
                    return messagesTurn(effectiveConfig, wireMessages, { ...options, signal: withTimeoutSignal(options?.signal) });
                }
                // Other formats: reuse string path; text-protocol tools still work.
                // The string transports report the stop signal themselves, so
                // capture it on the way through rather than re-parsing a body
                // this layer never sees.
                let passthroughFinish: FinishReason = 'unknown';
                const captured: ChatRequestOptions = {
                    ...options,
                    onFinishReason: (reason) => {
                        passthroughFinish = reason;
                        options?.onFinishReason?.(reason);
                    },
                };
                // One dispatch, shared with sendChatRequestOnce: the format →
                // transport rule is not restated per call path.
                const text = await stringTransportFor(effectiveConfig.apiFormat)(effectiveConfig, wireMessages, captured);
                return {
                    text,
                    reasoning: '',
                    toolCalls: [],
                    finishReason: passthroughFinish,
                    truncated: truncatesOutput(passthroughFinish),
                    assistantMessage: { role: 'assistant', content: text },
                } satisfies ChatTurnResult;
            },
            (effectiveConfig.name as ProviderName) || 'Provider',
            retryAttemptsForPolicy(effectiveConfig.retryPolicy),
            options?.signal,
            options?.onRetryAttempt
        );
        recordProviderSuccess(config.id, Date.now() - startedAt);
        return result;
    } catch (error) {
        const err = error as { name?: string; code?: string };
        const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError';
        if (!isAbort) recordProviderError(config.id, error);
        throw toFriendlyProviderError(error, `${effectiveConfig.name} · ${effectiveConfig.selectedModel}`);
    }
}

/** The buffered Electron result carries the full reasoning trace. Return only
 *  what the chunk channel did not already paint, so a provider that ignored
 *  stream:true loses no thought and a normal stream gains no duplicate. */
export function unstreamedReasoningTail(streamed: string, settled?: string): string {
    const full = settled ?? '';
    if (!full || full === streamed) return '';
    return full.startsWith(streamed) ? full.slice(streamed.length) : full;
}

/**
 * A stream on the desktop. The app sends the text in pieces, and thinking goes to `onReasoning`. Tool calls are handed
 * over at the end. When nothing was streamed, the whole answer comes at once.
 */
async function* streamViaElectronBridge(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    electronAPI: NonNullable<Window['electronAPI']>,
): AsyncGenerator<string, void, unknown> {
    const wireMessages = reasoningPreambleMessages(config, messages, options);
    const requestId = `provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const queue: string[] = [];
    let yielded = '';
    let sawTextChunk = false;
    let streamedReasoning = '';
    let wake: (() => void) | null = null;
    let settled = false;
    const notify = (): void => { wake?.(); wake = null; };
    // Some models write their thinking into the answer.
    const gate = createThinkingStreamGate();
    const unsubscribe = electronAPI.onProviderChunk?.((chunk) => {
        if (!chunk || chunk.requestId !== requestId) return;
        if (chunk.type === 'reasoning') {
            streamedReasoning += chunk.delta;
            options?.onReasoning?.(chunk.delta);
            return;
        }
        sawTextChunk = true;
        const gated = gate.push(chunk.delta);
        if (gated.orphanClose) {
            // Notify caller FIRST so already-yielded pre-</think> text moves
            // to reasoning before later queued chunks are flushed.
            options?.onOrphanThinkClose?.();
            if (queue.length > 0) {
                options?.onReasoning?.(queue.join(''));
                queue.length = 0;
            }
        }
        if (gated.thinking.length > 0) options?.onReasoning?.(gated.thinking);
        if (gated.visible) queue.push(gated.visible);
        notify();
    });
    const cancelRequest = (): void => { void electronAPI.cancelProviderChat?.(requestId); };
    options?.signal?.addEventListener('abort', cancelRequest, { once: true });
    if (options?.signal?.aborted) cancelRequest();
    // The longer limit for streams.
    const timeout = window.setTimeout(() => cancelRequest(), STREAM_TIMEOUT_MS);
    const invoke = electronAPI.providerChat!({
        config,
        messages: wireMessages,
        requestId,
        stream: true,
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
        reasoningEffort: options?.reasoningEffort,
        tools: options?.tools,
        toolChoice: options?.toolChoice,
        reasoningPatch: reasoningPatchFor(config, messages, options),
    }).catch((err: unknown): Awaited<ReturnType<NonNullable<typeof electronAPI.providerChat>>> => ({
        ok: false,
        message: err instanceof Error ? err.message : 'Provider bridge call failed.',
    })).finally(() => { settled = true; notify(); });
    try {
        while (true) {
            while (queue.length > 0) {
                const delta = queue.shift() as string;
                yielded += delta;
                yield delta;
            }
            if (settled) break;
            await new Promise<void>(resolve => { wake = resolve; });
        }
        while (queue.length > 0) {
            const delta = queue.shift() as string;
            yielded += delta;
            yield delta;
        }
        const result = await invoke;
        // Before the check below, or held-back text would appear twice.
        const flushed = gate.flush();
        if (flushed.thinking.length > 0) options?.onReasoning?.(flushed.thinking);
        if (flushed.visible) { yielded += flushed.visible; yield flushed.visible; }
        if (!result.ok) {
            const error = new Error(result.message || 'Provider request failed.');
            if (result.status !== undefined) (error as { status?: number }).status = result.status;
            if (result.code !== undefined) (error as { code?: string }).code = result.code;
            throw error;
        }
        const reasoningTail = unstreamedReasoningTail(streamedReasoning, result.reasoning);
        if (reasoningTail) options?.onReasoning?.(reasoningTail);
        if (result.toolCalls && result.toolCalls.length > 0) options?.onStreamToolCalls?.(result.toolCalls);
        reportUsageDirect(config, result.usage, options, messages);
        reportFinishReason(config, normalizeFinishReason(result.finishReason), options);
        // Adds what the stream missed, but only when it really continues the text. The full text can hold thinking that
        // was already taken out, so counting characters would repeat some of it.
        if (!sawTextChunk && !yielded && result.text) {
            const stripped = extractAndStripThinkBlocks(result.text);
            if (stripped.leaked) options?.onReasoning?.(stripped.leaked);
            if (stripped.visible) yield stripped.visible;
        } else if (result.text && result.text.startsWith(yielded) && result.text.length > yielded.length) {
            yield result.text.slice(yielded.length);
        }
    } finally {
        window.clearTimeout(timeout);
        options?.signal?.removeEventListener('abort', cancelRequest);
        if (typeof unsubscribe === 'function') unsubscribe();
    }
}

/**
 * A stream from any provider. In a browser only `chat_completions` streams. The other formats give the whole answer at
 * once.
 */
export async function* streamChatRequest(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    let yielded = false;
    try {
        for await (const delta of streamChatRequestOnce(config, messages, options)) {
            yielded = true;
            yield delta;
        }
    } catch (error) {
        // A second answer would be written below the first.
        if (yielded) throw error;
        const retry = contextRecoveryMessages(config, messages, options, error);
        if (!retry) throw error;
        yield* streamChatRequestOnce(config, retry, options);
    }
}

/** Tries again when a stream fails before its first text. */
function streamWithOpenRetry(
    makeStream: () => AsyncGenerator<string, void, unknown>,
    config: ProviderConfig,
    options?: ChatRequestOptions,
): AsyncGenerator<string, void, unknown> {
    return withStreamOpenRetry(
        makeStream,
        (config.name as ProviderName) || 'Provider',
        retryAttemptsForPolicy(config.retryPolicy),
        options?.signal,
        options?.onRetryAttempt,
    );
}

/** A stream this transport cannot open: the whole answer at once, with its
 *  tool calls delivered the way a live stream delivers them. */
async function bufferedStreamTurn(config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): Promise<string> {
    const turn = await sendChatTurnOnce(config, messages, options);
    if (turn.toolCalls.length > 0) options?.onStreamToolCalls?.(turn.toolCalls);
    return turn.text;
}

async function* streamChatRequestOnce(
    config: ProviderConfig,
    messages: ChatMessage[],
    callerOptions?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    assertHasKey(config);
    const options = withOutputRoom(config, callerOptions);
    const effectiveConfig = {
        ...config,
        apiKey: config.apiKey?.trim() || 'not-needed'
    };
    try {
        const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
        if (electronAPI?.isElectron && electronAPI.providerChat) {
            // The stream on the desktop can't ask for JSON, so such a request is sent without streaming.
            if (electronAPI.onProviderChunk && !options?.jsonMode) {
                yield* streamWithOpenRetry(
                    () => streamViaElectronBridge(effectiveConfig, messages, options, electronAPI),
                    effectiveConfig,
                    options,
                );
                return;
            }
            // An older desktop app, or a request for JSON.
            yield await sendChatRequestOnce(effectiveConfig, messages, options);
            return;
        }
        // Dev browser on localhost: route through the CORS-avoiding Vite
        // provider proxy, which passes SSE through. Direct SDK streaming from
        // the browser fails for providers without CORS headers (e.g. opencode).
        if (usesDevProviderProxy() && effectiveConfig.apiFormat !== 'local_cli') {
            const canStreamFormat = effectiveConfig.apiFormat === 'chat_completions'
                || (!options?.jsonMode && (
                    effectiveConfig.apiFormat === 'messages'
                    || effectiveConfig.apiFormat === 'responses'
                    || effectiveConfig.apiFormat === 'google'
                ));
            if (canStreamFormat) {
                const startedAt = Date.now();
                try {
                    yield* streamWithOpenRetry(
                        () => streamViaProxy(effectiveConfig, messages, options),
                        effectiveConfig,
                        options,
                    );
                    recordProviderSuccess(config.id, Date.now() - startedAt);
                } catch (streamError) {
                    const err = streamError as { name?: string; code?: string };
                    const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError';
                    if (!isAbort) recordProviderError(config.id, streamError);
                    throw streamError;
                }
                return;
            }
            // JSON-mode fallback for non-chat_completions formats through the proxy.
            yield await bufferedStreamTurn(effectiveConfig, messages, options);
            return;
        }
        if (effectiveConfig.apiFormat === 'chat_completions') {
            const startedAt = Date.now();
            try {
                yield* streamWithOpenRetry(
                    // A fresh timeout budget per attempt: the factory re-runs on
                    // every retry, so a 429-then-success sequence never spends
                    // one 300s budget across both attempts.
                    () => chatCompletionsStream(effectiveConfig, messages, { ...options, signal: withStreamTimeoutSignal(options?.signal) }),
                    effectiveConfig,
                    options,
                );
                recordProviderSuccess(config.id, Date.now() - startedAt);
            } catch (streamError) {
                const err = streamError as { name?: string; code?: string };
                const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'TimeoutError';
                if (!isAbort) recordProviderError(config.id, streamError);
                throw streamError;
            }
            return;
        }
        // Inside the `try`, so that its errors get a readable message too.
        yield await bufferedStreamTurn(effectiveConfig, messages, options);
    } catch (error) {
        throw toFriendlyProviderError(error, effectiveConfig.name);
    }
}

/**
 * Stream chat_completions through the localhost dev provider proxy. The proxy
 * pipes the upstream SSE response through; we parse `data:` events here and
 * yield content deltas while forwarding reasoning deltas to onReasoning.
 */
/** Puts the pieces of streamed tool calls together. */
class StreamToolCallBuffer {
    private readonly parts = new Map<number, { id: string; name: string; args: string }>();
    private readonly emitted = new Set<number>();
    private lastActiveIdx: number | null = null;

    push(delta: unknown): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
        const frags = (delta as { tool_calls?: unknown })?.tool_calls;
        if (!Array.isArray(frags)) return [];
        const ready: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
        frags.forEach((f: { index?: number; id?: string; function?: { name?: string; arguments?: string } }, position: number) => {
            // Complete buffered messages omit index; array position is the only
            // stable identity that keeps parallel calls from merging into one.
            const idx = Number.isFinite(f?.index) ? Number(f.index) : position;
            if (this.lastActiveIdx !== null && idx > this.lastActiveIdx) {
                const completed = this.completeIndex(this.lastActiveIdx);
                if (completed) ready.push(completed);
            }
            this.lastActiveIdx = idx;
            const part = this.parts.get(idx) ?? { id: '', name: '', args: '' };
            if (typeof f?.id === 'string' && f.id) part.id = f.id;
            // Some OpenAI-compat gateways repeat the full function.name on every
            // delta chunk; avoid duplicating an identical name prefix.
            if (typeof f?.function?.name === 'string' && f.function.name && f.function.name !== part.name) {
                part.name += f.function.name;
            }
            if (typeof f?.function?.arguments === 'string') part.args += f.function.arguments;
            this.parts.set(idx, part);
        });
        return ready;
    }

    pushFragment(index: number, init: { id?: string; name?: string; argsDelta?: string }): void {
        const idx = Number.isFinite(index) ? index : 0;
        const part = this.parts.get(idx) ?? { id: '', name: '', args: '' };
        if (typeof init.id === 'string' && init.id) part.id = init.id;
        if (typeof init.name === 'string' && init.name) part.name += init.name;
        if (typeof init.argsDelta === 'string' && init.argsDelta) part.args += init.argsDelta;
        this.parts.set(idx, part);
    }

    /** Emit a single tool call as soon as its block closes (or the stream
     *  moves to a subsequent index) when its JSON arguments already parse cleanly. */
    completeIndex(index: number): { id: string; name: string; arguments: Record<string, unknown> } | null {
        if (this.emitted.has(index)) return null;
        const part = this.parts.get(index);
        if (!part || !part.name) return null;
        const parsed = parseStreamedToolArguments(part.args);
        if ('_unparsed' in parsed) return null;
        if (!part.id) part.id = `call_${Math.random().toString(36).slice(2, 10)}`;
        this.emitted.add(index);
        return { id: part.id, name: part.name, arguments: parsed };
    }

    /** Deliver complete calls to onStreamToolCalls; returns them (null = none). */
    finish(options?: Pick<ChatRequestOptions, 'onStreamToolCalls'>): Array<{ id: string; name: string; arguments: Record<string, unknown> }> | null {
        if (this.parts.size === 0) return null;
        const calls = [...this.parts.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, p]) => ({
                id: p.id || `call_${Math.random().toString(36).slice(2, 10)}`,
                name: p.name,
                arguments: parseStreamedToolArguments(p.args),
            }))
            .filter(c => c.name.length > 0);
        if (calls.length > 0) options?.onStreamToolCalls?.(calls);
        return calls.length > 0 ? calls : null;
    }
}

/** Tool-call arguments accumulate as a JSON string; strip markdown fences and
 *  trailing commas tolerantly while keeping truncated streams marked. */
const parseStreamedToolArguments = (raw: string): Record<string, unknown> => {
    if (!raw.trim()) return {};
    const parsed = parseTolerantJsonObject(raw);
    if (parsed !== null) return parsed;
    return { _unparsed: raw };
};

/** The fields for the thinking level. Undefined when it is left to the provider. */
const reasoningPatchFor = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): Record<string, unknown> | undefined => {
    const effort = options?.reasoningEffort ?? 'auto';
    if (config.apiFormat === 'messages') {
        options?.onWireAudit?.(anthropicWireAudit(config, messages, options));
        return undefined;
    }
    if (config.apiFormat === 'google') {
        const geminiThinking = geminiThinkingParams(
            options?.jsonMode,
            config.selectedModel || '',
            effort,
            options?.maxTokens ?? 4096,
        );
        const audit: ReturnType<typeof buildReasoningPatch>['audit'] = geminiThinking
            ? {
                route: 'gemini-thinking',
                effort,
                applied: true,
                reason: `thinkingConfig.thinkingBudget=${geminiThinking.thinkingBudget}`,
            }
            : {
                route: 'none',
                effort,
                applied: false,
                reason: options?.jsonMode
                    ? 'google generateContent: JSON mode sends no thinkingConfig'
                    : (effort === 'off'
                        ? 'google generateContent: effort=off suppresses thinkingConfig'
                        : 'google generateContent: no thinkingConfig for this model'),
            };
        options?.onWireAudit?.(audit);
        return undefined;
    }
    if (!options?.reasoningEffort || options.reasoningEffort === 'auto') return undefined;
    const { patch, audit } = buildReasoningPatch(config, options.reasoningEffort);
    options?.onWireAudit?.(audit);
    return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * Some gateways send no thinking when a long prompt goes straight to tool calls. This separate message at the start
 * asks for it.
 */
export const reasoningPreambleMessages = (
    config: Pick<ProviderConfig, 'id' | 'baseUrl' | 'apiFormat' | 'selectedModel'>,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): ChatMessage[] => {
    if (config.apiFormat !== 'chat_completions' || !options?.tools?.length) return messages;
    const { audit } = buildReasoningPatch(config, options.reasoningEffort ?? 'auto');
    if (audit.route !== 'custom-effort' || !audit.applied) return messages;
    if (messages[0]?.role === 'system' && messages[0].content === REASONING_CHANNEL_PROMPT) return messages;
    return [{ role: 'system', content: REASONING_CHANNEL_PROMPT }, ...messages];
};

export interface BrowserSseParsedBatch {
    reasoningDeltas: string[];
    textDeltas: string[];
    readyToolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    orphanClose?: boolean;
    finishReason?: FinishReason;
    usagePayload?: unknown;
    error?: Error;
    done?: boolean;
}

/**
 * Reads a stream in any of the four formats, for the dev proxy and the tests. A line is one message, a message can be
 * cut by a chunk, and `<think>` tags are sorted out.
 */
export const createBrowserSseParser = (apiFormat: ProviderConfig['apiFormat']) => {
    let lineBuf = '';
    let dataLines: string[] = [];
    const gate = createThinkingStreamGate();
    const toolBuf = new StreamToolCallBuffer();
    let droppedEvents = 0;

    const toChunkError = (chunk: WireStreamChunk | null): Error | null => {
        if (!chunk || typeof chunk !== 'object') return null;
        const errObj = chunk.error && typeof chunk.error === 'object' ? chunk.error : null;
        const isErrEvent = chunk.type === 'error' || chunk.type === 'response.failed';
        if (!errObj && !chunk.error && !isErrEvent) return null;
        const message = errObj?.message
            || errObj?.type
            || chunk.response?.error?.message
            || (typeof chunk.error === 'string' ? chunk.error : '')
            || `Provider stream error (${errObj?.code ?? 'unknown'})`;
        const error = new Error(String(message));
        const code = errObj?.code ?? chunk.status;
        if (typeof code === 'number') (error as ProviderError).status = code;
        else if (typeof code === 'string' && /^\d{3}$/.test(code)) (error as ProviderError).status = Number(code);
        if (errObj?.status !== undefined) (error as ProviderError).status = errObj.status;
        return error;
    };

    const routeVisible = (rawText: string, batch: BrowserSseParsedBatch): void => {
        if (!rawText) return;
        const gated = gate.push(rawText);
        if (gated.orphanClose) {
            batch.orphanClose = true;
            if (batch.textDeltas.length > 0) {
                batch.reasoningDeltas.push(...batch.textDeltas);
                batch.textDeltas.length = 0;
            }
        }
        if (gated.thinking.length > 0) batch.reasoningDeltas.push(gated.thinking);
        if (gated.visible.length > 0) batch.textDeltas.push(gated.visible);
    };

    const handleChunk = (chunk: WireStreamChunk, batch: BrowserSseParsedBatch): void => {
        const err = toChunkError(chunk);
        if (err) {
            batch.error = err;
            batch.done = true;
            return;
        }
        if (apiFormat === 'messages') {
            if (chunk?.type === 'message_start' && chunk?.message?.usage) {
                batch.usagePayload = { usage: chunk.message.usage };
            } else if (chunk?.type === 'content_block_start' && chunk?.content_block?.type === 'tool_use') {
                toolBuf.pushFragment(chunk.index ?? 0, {
                    id: chunk.content_block.id || '',
                    name: chunk.content_block.name || '',
                });
            } else if (chunk?.type === 'content_block_delta') {
                const d = chunk.delta && typeof chunk.delta === 'object' ? chunk.delta : {};
                if (d.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0) {
                    routeVisible(d.text, batch);
                } else if (d.type === 'thinking_delta' || d.type === 'reasoning_delta') {
                    const reasoning = typeof d.thinking === 'string' ? d.thinking : (typeof d.text === 'string' ? d.text : '');
                    if (reasoning.length > 0) batch.reasoningDeltas.push(reasoning);
                } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                    toolBuf.pushFragment(chunk.index ?? 0, { argsDelta: d.partial_json });
                }
            } else if (chunk?.type === 'content_block_stop') {
                const ready = toolBuf.completeIndex(chunk.index ?? 0);
                if (ready) {
                    batch.readyToolCalls ??= [];
                    batch.readyToolCalls.push(ready);
                }
            } else if (chunk?.type === 'message_delta') {
                if (chunk.usage) batch.usagePayload = chunk;
                if (chunk.delta && typeof chunk.delta === 'object' && chunk.delta.stop_reason) batch.finishReason = normalizeFinishReason(chunk.delta.stop_reason);
            } else if (chunk?.type === 'message_stop') {
                batch.done = true;
            }
            return;
        }
        if (apiFormat === 'responses') {
            if (chunk?.type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
                routeVisible(chunk.delta, batch);
            } else if (
                (chunk?.type === 'response.reasoning_summary_text.delta'
                    || chunk?.type === 'response.output_reasoning.text.delta'
                    || chunk?.type === 'response.reasoning_text.delta')
                && typeof chunk.delta === 'string'
                && chunk.delta.length > 0
            ) {
                batch.reasoningDeltas.push(chunk.delta);
            } else if (chunk?.type === 'response.output_item.added' && chunk?.item?.type === 'function_call') {
                toolBuf.pushFragment(chunk.output_index ?? 0, {
                    id: chunk.item.call_id || chunk.item.id || '',
                    name: chunk.item.name || '',
                });
            } else if (chunk?.type === 'response.function_call_arguments.delta' && typeof chunk.delta === 'string') {
                toolBuf.pushFragment(chunk.output_index ?? 0, { argsDelta: chunk.delta });
            } else if (chunk?.type === 'response.function_call_arguments.done' || chunk?.type === 'response.output_item.done') {
                const ready = toolBuf.completeIndex(chunk.output_index ?? 0);
                if (ready) {
                    batch.readyToolCalls ??= [];
                    batch.readyToolCalls.push(ready);
                }
            } else if (chunk?.type === 'response.completed') {
                if (chunk.response?.usage) batch.usagePayload = { usage: chunk.response.usage };
                const status = chunk.response?.status;
                if (status) batch.finishReason = normalizeFinishReason(status);
                batch.done = true;
            }
            return;
        }
        if (apiFormat === 'google') {
            if (chunk?.usageMetadata) batch.usagePayload = chunk;
            const candidate = chunk?.candidates?.[0];
            if (candidate?.finishReason) batch.finishReason = normalizeFinishReason(candidate.finishReason);
            const parts = candidate?.content?.parts;
            if (Array.isArray(parts)) {
                for (const part of parts) {
                    if (!part || typeof part.text !== 'string' || part.text.length === 0) continue;
                    if (part.thought === true) batch.reasoningDeltas.push(part.text);
                    else routeVisible(part.text, batch);
                }
            }
            return;
        }
        // chat_completions (default)
        if (chunk?.usage) batch.usagePayload = chunk;
        const finish = chunk?.choices?.[0]?.finish_reason;
        if (finish) batch.finishReason = normalizeFinishReason(finish);
        const bufferedMessage = chunk?.choices?.[0]?.message;
        if (bufferedMessage && !chunk?.choices?.[0]?.delta) {
            // Some gateways ignore stream:true and label a normal JSON body as
            // a stream. Read its message shape instead of consuming it as an
            // empty delta and losing both reasoning and native tool calls.
            const buffered = readWireBody('chat_completions', chunk);
            if (buffered.reasoning) batch.reasoningDeltas.push(buffered.reasoning);
            routeVisible(buffered.text, batch);
            toolBuf.push({ tool_calls: bufferedMessage.tool_calls });
            return;
        }
        const delta = chunk?.choices?.[0]?.delta || {};
        const readyCalls = toolBuf.push(delta);
        if (readyCalls.length > 0) {
            batch.readyToolCalls ??= [];
            batch.readyToolCalls.push(...readyCalls);
        }
        const reasoning = deltaReasoning(delta);
        if (reasoning.length > 0) batch.reasoningDeltas.push(reasoning);
        routeVisible(deltaVisibleText(delta), batch);
    };

    const dispatchDataLines = (batch: BrowserSseParsedBatch): void => {
        if (dataLines.length === 0) return;
        const data = dataLines.join('\n').trim();
        dataLines = [];
        if (!data) return;
        if (data === '[DONE]') {
            batch.done = true;
            return;
        }
        let chunk: WireStreamChunk;
        try {
            chunk = JSON.parse(data);
        } catch {
            droppedEvents += 1;
            if (droppedEvents === 1) console.warn(`[ProxyStream] Dropping non-JSON SSE events (first seen: ${data.slice(0, 80)})`);
            return;
        }
        handleChunk(chunk, batch);
    };

    const processLine = (rawLine: string, batch: BrowserSseParsedBatch): void => {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
            dispatchDataLines(batch);
            return;
        }
        if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
            const joined = dataLines.join('\n').trim();
            if (joined === '[DONE]') {
                dataLines = [];
                batch.done = true;
                return;
            }
            if (joined.startsWith('{') || joined.startsWith('[')) {
                try {
                    const parsed = JSON.parse(joined);
                    dataLines = [];
                    handleChunk(parsed, batch);
                } catch {
                    // Multi-line JSON event; wait for remaining data: lines or blank line.
                }
            }
            return;
        }
        if (dataLines.length === 0 && line.trimStart().startsWith('{')) {
            try {
                const parsed = JSON.parse(line);
                handleChunk(parsed, batch);
            } catch {
                // Ignore incomplete/non-JSON non-data line.
            }
        }
    };

    return {
        push(textChunk: string): BrowserSseParsedBatch {
            const batch: BrowserSseParsedBatch = { reasoningDeltas: [], textDeltas: [] };
            if (!textChunk) return batch;
            lineBuf = (lineBuf + textChunk).replace(/\r\n/g, '\n');
            let nl: number;
            while ((nl = lineBuf.indexOf('\n')) >= 0) {
                const line = lineBuf.slice(0, nl);
                lineBuf = lineBuf.slice(nl + 1);
                processLine(line, batch);
                if (batch.error) return batch;
            }
            return batch;
        },
        flush(options?: Pick<ChatRequestOptions, 'onStreamToolCalls'>): BrowserSseParsedBatch {
            const batch: BrowserSseParsedBatch = { reasoningDeltas: [], textDeltas: [] };
            if (lineBuf.length > 0) {
                const trailingLine = lineBuf;
                lineBuf = '';
                processLine(trailingLine, batch);
                if (batch.error) return batch;
            }
            dispatchDataLines(batch);
            if (batch.error) return batch;
            const flushed = gate.flush();
            if (flushed.thinking.length > 0) batch.reasoningDeltas.push(flushed.thinking);
            if (flushed.visible.length > 0) batch.textDeltas.push(flushed.visible);
            toolBuf.finish(options);
            return batch;
        },
    };
};

async function* streamViaProxy(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    const wireMessages = reasoningPreambleMessages(config, messages, options);
    // One try. `withStreamOpenRetry` at the caller tries again, and only before the first text.
    const patch = reasoningPatchFor(config, messages, options);
    const response = await (async () => {
        const attempt = await fetch(DEV_PROVIDER_PROXY_PATH, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                config,
                messages: wireMessages,
                maxTokens: options?.maxTokens,
                temperature: options?.temperature,
                reasoningEffort: options?.reasoningEffort,
                jsonMode: options?.jsonMode,
                jsonSchema: resolveWireJsonSchema(config, options),
                // The tools must be sent here too, or the dev browser would have none.
                tools: options?.tools,
                toolChoice: options?.toolChoice,
                ...(options?.tools?.length ? { tool_choice: options?.toolChoice ?? 'auto' } : options?.toolChoice ? { tool_choice: options.toolChoice } : {}),
                // Reasoning patch is translated CLIENT-side (capability classes
                // live in reasoningControls); the middleware just merges it.
                reasoningPatch: patch,
                ...(patch ?? {}),
                stream: true,
            }),
            signal: withStreamTimeoutSignal(options?.signal),
        });
        if (!attempt.ok || !attempt.body) {
            const result = await attempt.json().catch(() => null);
            const message = result?.message || `Provider stream failed (${attempt.status}).`;
            const error = new Error(message);
            // Many providers don't repeat the status in their text. Without it a rate limit wouldn't be recognized.
            (error as ProviderError).status = result?.status ?? attempt.status;
            throw error;
        }
        return attempt;
    })();
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        const data = await response.json().catch(() => ({}));
        if (data?.error) {
            // Some gateways send an error as the first message of a stream. Its code goes along, so that it can be
            // judged.
            const frameError = new Error(data.error.message || 'Provider request failed.');
            const frame = data.error as { code?: unknown; status?: unknown };
            if (frame?.code !== undefined) (frameError as { code?: unknown }).code = frame.code;
            if (typeof frame?.status === 'number') (frameError as { status?: number }).status = frame.status;
            throw frameError;
        }
        const { text, reasoning } = readWireBody(config.apiFormat, data);
        if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
        reportUsage(config, data, options, messages);
        observeFinishReason(config, data, options);
        const toolCalls = config.apiFormat === 'messages'
            ? readAnthropicToolCalls(data).assistantFields.tool_calls
            : data?.choices?.[0]?.message?.tool_calls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
            const calls = toolCalls.map((tc: { id?: string; function?: { name?: unknown; arguments?: unknown } } | null, i: number) => ({
                id: tc?.id || `call_${i}`,
                name: String(tc?.function?.name || ''),
                arguments: parseStreamedToolArguments(String(tc?.function?.arguments || '')),
            })).filter((c: { name: string }) => c.name);
            if (calls.length > 0) options?.onStreamToolCalls?.(calls);
        }
        if (text) yield text;
        return;
    }
    if (!response.body) {
        throw new Error('Provider stream returned no body.');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createBrowserSseParser(config.apiFormat);
    let proxyFinish: FinishReason | undefined;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const batch = parser.push(decoder.decode(value, { stream: true }));
            if (batch.usagePayload) reportUsage(config, batch.usagePayload, options, messages);
            if (batch.finishReason) proxyFinish = batch.finishReason;
            if (batch.orphanClose) options?.onOrphanThinkClose?.();
            if (batch.readyToolCalls) {
                for (const ready of batch.readyToolCalls) options?.onStreamToolCallReady?.(ready);
            }
            for (const r of batch.reasoningDeltas) options?.onReasoning?.(r);
            for (const t of batch.textDeltas) yield t;
            if (batch.error) throw batch.error;
        }
        const tailBatch = parser.flush(options);
        if (tailBatch.usagePayload) reportUsage(config, tailBatch.usagePayload, options, messages);
        if (tailBatch.finishReason) proxyFinish = tailBatch.finishReason;
        if (tailBatch.orphanClose) options?.onOrphanThinkClose?.();
        for (const r of tailBatch.reasoningDeltas) options?.onReasoning?.(r);
        for (const t of tailBatch.textDeltas) yield t;
        if (tailBatch.error) throw tailBatch.error;
        reportFinishReason(config, proxyFinish ?? 'unknown', options);
    } finally {
        reader.releaseLock();
    }
}

/**
 * Quick single-turn response from a provider.
 */
export async function getQuickResponse(
    config: ProviderConfig,
    prompt: string,
    historyOrSystem?: string | readonly unknown[],
    options?: ChatRequestOptions
): Promise<string> {
    const chatMessages: ChatMessage[] = [];

    if (Array.isArray(historyOrSystem)) {
        historyOrSystem.forEach(msg => {
            if (msg && typeof msg === 'object') {
                if ('role' in msg && 'text' in msg) {
                    const r = msg.role;
                    const role = r === 'user' || r === 'USER'
                        ? 'user'
                        : r === 'system' || r === 'SYSTEM'
                            ? 'system'
                            : 'assistant';
                    chatMessages.push({
                        role,
                        content: typeof msg.text === 'string' ? msg.text : ''
                    });
                } else if ('role' in msg && 'content' in msg) {
                    chatMessages.push(msg as ChatMessage);
                }
            }
        });
    } else if (typeof historyOrSystem === 'string' && historyOrSystem.trim()) {
        chatMessages.push({ role: 'system', content: historyOrSystem });
    }

    if (!chatMessages.some(m => m.content === prompt)) {
        chatMessages.push({ role: 'user', content: prompt });
    }

    return sendChatRequest(config, chatMessages, { maxTokens: 2048, ...options });
}

/**
 * Test a provider connection with a minimal request.
 */
export async function testConnection(config: ProviderConfig): Promise<{ success: boolean; message: string }> {
    const model = config.selectedModel?.trim();
    if (!model) {
        return { success: false, message: 'Choose a model before testing the connection.' };
    }

    try {
        const testConfig = {
            ...config,
            apiKey: config.apiKey?.trim() || 'not-needed',
            selectedModel: model,
        };
        const result = await sendChatRequest(
            testConfig,
            [{ role: 'user', content: 'Reply with exactly: OK' }],
            { maxTokens: 64, temperature: 0, signal: AbortSignal.timeout(30_000) }
        );
        // A 200 can come with an empty or wrong answer.
        if (!/OK/i.test(result || '')) {
            return { success: false, message: `${config.name} · ${model} responded without the expected 'OK'.` };
        }
        return { success: true, message: `${config.name} · ${model} replied OK` };
    } catch (error) {
        return { success: false, message: (error as { message?: string }).message || 'Connection failed' };
    }
}
