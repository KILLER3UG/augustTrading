/**
 * providerTransport — the desktop provider bridge, split out of main.cjs.
 *
 * WHY THIS EXISTS. main.cjs boots the whole app and owns the window, the IPC
 * handlers and the updater; this module owns only the wire: model discovery,
 * request shaping for the four API formats, the redirect/SSRF-safe fetch, and
 * the streamed SSE consumer. The split is a pure move — every decision,
 * response shape and channel payload is unchanged from the inline block it
 * replaced.
 *
 * The URL host policy and the thinking/temperature rules come from
 * shared/providerRequestPolicy.cjs, the SAME module the renderer and the Vite
 * dev proxy use, so the three transports cannot drift apart.
 */

const { net } = require('electron');
const policy = require('../shared/providerRequestPolicy.cjs');
const { createSseParser } = require('./sseParser.cjs');

// Controllers for provider requests in flight, keyed by requestId, so the
// provider:cancel channel can abort one.
const activeProviderRequests = new Map();

// =============================================================================
// PROVIDER TRANSPORT — main-process requests avoid renderer CORS restrictions
// =============================================================================

/**
 * Validate + normalize a configured provider baseUrl. The rules live in
 * shared/providerRequestPolicy.cjs — the SAME module the renderer and the
 * vite dev proxy use. Desktop used to carry a third inline copy, and the
 * dev proxy a fourth that stripped only four endpoint path suffixes, so a
 * baseUrl pasted straight from a provider's docs normalized DIFFERENTLY per
 * transport (the same saved provider worked on one runtime and 404'd on the
 * other). The old desktop-only localhost HTTP rule also rejected saved LAN
 * setups (e.g. http://192.168.x:11434) that worked fine on web.
 */
const normalizeProviderUrl = (url) => policy.normalizeProviderUrl(url);

function getDiscoveryCandidateUrls(baseUrl, isGemini, apiKey) {
    if (isGemini) {
        return [`${baseUrl.replace(/\/+$/, '')}/models?key=${encodeURIComponent(apiKey)}`];
    }
    const urls = [`${baseUrl}/models`];
    if (baseUrl.endsWith('/v1')) {
        const withoutV1 = baseUrl.slice(0, -3);
        if (withoutV1) urls.push(`${withoutV1}/models`);
    } else {
        urls.push(`${baseUrl}/v1/models`);
    }
    if (policy.isLocalBaseUrl(baseUrl)) {
        urls.push(`${baseUrl.replace(/\/v1$/, '')}${policy.OLLAMA_TAGS_PATH}`);
    }
    return [...new Set(urls)];
}

function discoverProviderDetails(config) {
    const baseUrl = normalizeProviderUrl(config?.baseUrl);
    const apiKey = String(config?.apiKey || '').trim();
    // Local model servers (Ollama / LM Studio) answer /models with no auth —
    // demanding a key here made desktop discovery reject exactly the hosts
    // that never have one. Remote providers still require a key.
    if (!apiKey && !policy.isLocalBaseUrl(config?.baseUrl)) {
        throw new Error('API key is required to discover models.');
    }
    const isGemini = config?.apiFormat === 'google' || policy.isGoogleGeminiBaseUrl(baseUrl);
    const isAnthropic = config?.apiFormat === 'messages' && !isGemini;
    const urls = getDiscoveryCandidateUrls(baseUrl, isGemini, apiKey);
    const headers = {
        Accept: 'application/json',
    };
    if (isAnthropic) {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = policy.ANTHROPIC_API_VERSION;
    } else if (!isGemini && apiKey && apiKey !== 'not-needed') {
        headers.Authorization = `Bearer ${apiKey}`;
    }
    return { urls, headers };
}

// Wall-clock budget for one main-process provider request (headers OR body
// phase), matching the browser's stream budget (STREAM_TIMEOUT_MS 300s).
const PROVIDER_REQUEST_TIMEOUT_MS = policy.PROVIDER_STREAM_TIMEOUT_MS;

/**
 * net.fetch wrapper: redirect:'manual' + re-validation of EVERY Location hop
 * against the shared provider-URL policy (SSRF). net.fetch follows redirects
 * by default, so the HTTPS+host gate on the configured endpoint only ever
 * checked the INITIAL URL: a malicious/compromised provider could 302 the
 * main process (which has no CORS confinement) to internal or plain-HTTP
 * targets and the body still returned to the renderer.
 *
 * The hop-walking itself now lives in shared/providerRequestPolicy.cjs as
 * `fetchFollowingSafeRedirects`, because this policy is not desktop-only: the
 * vite dev proxy used a plain `fetch`, which follows redirects silently, so
 * the same request was checked against one hop policy on desktop and another
 * on localhost. The policy is shared; only the fetch implementation differs,
 * which is why the shared function takes it as a parameter.
 */
const fetchUpstream = (url, init) => policy.fetchFollowingSafeRedirects(
    async (target, targetInit) => {
        // Per hop, BEFORE the socket: the literal policy ran in the walker;
        // this resolves the NAME and refuses an inward answer (DNS rebinding).
        // allowLoopback keeps the trader's own localhost/LAN model server.
        await policy.assertSafeResolvedUrl(target, { allowLoopback: policy.isLocalBaseUrl(url) });
        return net.fetch(target, targetInit);
    },
    url,
    init,
);

async function sendDiscoverRequest(config) {
    const { urls, headers } = discoverProviderDetails(config);
    let lastResult = { ok: false, status: 0, body: '' };
    let timedOut = false;

    for (const url of urls) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), policy.PROVIDER_DISCOVERY_TIMEOUT_MS);
        try {
            const response = await fetchUpstream(url, {
                method: 'GET',
                headers,
                signal: controller.signal,
            });
            const body = await response.text();
            lastResult = { ok: response.ok, status: response.status, body };
            if (response.ok || response.status !== 404) {
                return lastResult;
            }
        } catch (error) {
            // Same rule as the renderer: one hanging endpoint must not cancel
            // the candidate chain it is being tried by.
            if (error?.name === 'AbortError') timedOut = true;
            lastResult = { ok: false, status: 0, body: error instanceof Error ? error.message : String(error) };
        } finally {
            clearTimeout(timeout);
        }
    }
    if (timedOut) {
        throw new Error('Model discovery timed out — check the base URL.');
    }
    return lastResult;
}

// Streaming parity for the desktop chat dock: the renderer opts in per call
// (stream:true). jsonMode/jsonSchema calls stay buffered (they need the whole
// body to validate), and the google format's stream wire (JSON-array SSE) is
// not parsed here — those requests keep today's one-shot path.
const STREAMABLE_FORMATS = new Set(['chat_completions', 'messages', 'responses', 'google']);
function streamRequested(request) {
    return request?.stream === true
        && !request.jsonMode && !request.jsonSchema
        && STREAMABLE_FORMATS.has(request?.config?.apiFormat);
}

function providerRequestDetails(request) {
    const config = request?.config || {};
    const format = config.apiFormat;
    const baseUrl = normalizeProviderUrl(config.baseUrl);
    const messages = Array.isArray(request.messages) ? request.messages : [];
    const model = String(config.selectedModel || '').trim();
    if (!model) throw new Error('Choose a model before sending a provider request.');

    const headers = { 'Content-Type': 'application/json' };
    const apiKey = String(config.apiKey || '').trim();
    let url;
    let body;

    if (format === 'chat_completions') {
        url = `${baseUrl}/chat/completions`;
        if (apiKey && apiKey !== 'not-needed') headers.Authorization = `Bearer ${apiKey}`;
        body = {
            model,
            messages,
            max_tokens: request.maxTokens ?? 4096,
            temperature: request.temperature ?? 0.7,
        };
        // Same reasoning-side-channel ask the renderer makes. It lived only
        // in the renderer, so the PACKAGED APP never sent it: the dock asks
        // THIS process to build the provider request, so the same seat
        // returned its thinking on the web and not on the desktop — the
        // Thinking row simply stayed empty, with no error to explain it.
        policy.requestReasoningSideChannel(config, body, request.reasoningEffort);
        if (request.jsonSchema && request.jsonSchema.schema) {
            // Pre-resolved by the renderer's jsonSchema capability class —
            // apply as-is; the degrade below is the safety net either way.
            body.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: request.jsonSchema.name || 'august_json',
                    strict: false,
                    schema: request.jsonSchema.schema,
                },
            };
        } else if (request.jsonMode) body.response_format = { type: 'json_object' };
        if (Array.isArray(request.tools) && request.tools.length > 0) {
            body.tools = request.tools;
            body.tool_choice = request.toolChoice || 'auto';
        }
    } else if (format === 'messages') {
        url = `${baseUrl}/messages`;
        if (apiKey) headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = policy.ANTHROPIC_API_VERSION;
        headers['anthropic-dangerous-direct-browser-access'] = 'true';
        // EVERY system row, in order, joined once. Keeping only the first
        // silently dropped a later one (the compaction digest, a
        // quick-response prefix), and the renderer now joins them too.
        const systemText = messages
            .filter(message => message?.role === 'system')
            .map(message => contentToText(message.content))
            .filter(text => text.length > 0)
            .join('\n\n');
        body = {
            model,
            max_tokens: request.maxTokens ?? 4096,
            messages: messages.filter(message => message?.role !== 'system').map(message => ({
                role: message.role,
                content: toAnthropicContent(message.content)
            })),
        };
        // Cache breakpoint on the stable system block (shared policy, O-58).
        if (systemText) body.system = policy.anthropicCachedSystem(systemText);
        // Temperature + extended thinking come from the SHARED policy module
        // (identical to the renderer by construction): 0.7 default when no
        // thinking, thinking active → temperature omitted, effort-scaled
        // budget from request.reasoningEffort (the renderer now forwards the
        // composer tier over the bridge). The old inline copy had a stale
        // Claude regex (missed sonnet-5/opus-5), a fixed 0.35 budget, ignored
        // 'off', and only passed temperature when explicitly defined.
        const thinkingFields = policy.anthropicThinkingFields({
            modelId: model,
            displayName: String(config.name || ''),
            capabilityOverride: config.thinkingCapable,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
            jsonMode: request.jsonMode,
            reasoningEffort: request.reasoningEffort,
        });
        if (typeof thinkingFields.temperature === 'number') body.temperature = thinkingFields.temperature;
        if (thinkingFields.thinking) body.thinking = thinkingFields.thinking;
    } else if (format === 'responses') {
        url = `${baseUrl}/responses`;
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const systemText = messages
            .filter(message => message?.role === 'system')
            .map(message => contentToText(message.content))
            .filter(text => text.length > 0)
            .join('\n\n');
        body = {
            model,
            input: messages.filter(message => message?.role !== 'system').map(message => ({
                role: message.role,
                content: typeof message.content === 'string'
                    ? message.content
                    : message.content.map(part => part.type === 'text'
                        ? { type: 'input_text', text: part.text }
                        : { type: 'input_image', image_url: part.image_url.url })
            })),
            ...(systemText ? { instructions: systemText } : {}),
            max_output_tokens: request.maxTokens ?? 4096,
            ...(request.reasoningPatch?.reasoning ? {} : { temperature: request.temperature ?? 0.7 }),
        };
    } else if (format === 'google') {
        const geminiModel = model.replace(/^models\//, '');
        const geminiStream = streamRequested(request);
        url = geminiStream
            ? `${baseUrl}/models/${encodeURIComponent(geminiModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`
            : `${baseUrl}/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        if (apiKey) headers['x-goog-api-key'] = apiKey;
        const systemBits = [];
        const contents = [];
        for (const message of messages) {
            if (message?.role === 'system') {
                const text = contentToText(message.content);
                if (text) systemBits.push(text);
                continue;
            }
            const parts = toGeminiParts(message.content);
            if (parts.length === 0) continue;
            const role = message.role === 'assistant' || message.role === 'model' ? 'model' : 'user';
            const last = contents[contents.length - 1];
            if (last && last.role === role) last.parts.push(...parts);
            else contents.push({ role, parts });
        }
        if (contents.length === 0) {
            contents.push({ role: 'user', parts: [{ text: systemBits.join('\n\n') || ' ' }] });
            systemBits.length = 0;
        } else if (contents[0].role !== 'user') {
            contents.unshift({ role: 'user', parts: [{ text: 'Continue.' }] });
        }
        body = {
            contents,
            generationConfig: {
                temperature: request.temperature ?? 0.7,
                maxOutputTokens: request.maxTokens ?? 4096,
            },
        };
        if (systemBits.length > 0) body.systemInstruction = { parts: [{ text: systemBits.join('\n\n') }] };
        if (request.jsonMode) body.generationConfig.responseMimeType = 'application/json';
        // Canonical Gemini thinking decision (includeThoughts + budget, never
        // under JSON mode) from the shared policy module.
        //
        // The output cap is REQUIRED, not optional: Gemini bills thinking
        // tokens INSIDE maxOutputTokens, so a budget at or above the cap is a
        // hard 400. The renderer always passed it (utils/googleGeminiFormat.ts
        // passes the 4th arg); this call site did not, so the clamp never
        // engaged here. Executed against a mock enforcing the documented rule:
        // effort=high with the app's TASK_BUDGETS.analysis (8192) emitted
        // thinkingBudget=8192 == the cap → 400, and the moderator verdict
        // (max effort, 12288) emitted 16384 → 400. The default profile is
        // `quality`, so this was the DEFAULT desktop path for any Gemini
        // seat, not an edge case.
        const geminiThinking = policy.geminiThinkingParams(
            request.jsonMode,
            geminiModel,
            request.reasoningEffort,
            request.maxTokens || 4096,
        );
        if (geminiThinking) body.generationConfig.thinkingConfig = geminiThinking;
        else delete body.generationConfig.thinkingConfig;
    } else {
        throw new Error('Unknown provider API format.');
    }

    // Reasoning knob parity with the vite dev proxy (vite.config.ts): the
    // renderer translates the composer's effort tier into wire fields
    // (reasoningControls capability classes) and sends them as reasoningPatch;
    // merge them into whatever body shape the format built. Absent ⇒ no
    // change. Without this, desktop requests ran thinking-default gateways
    // (GLM/DeepSeek/xAI) in thinking mode even at off/low effort, while
    // localhost disabled it — the same prompt answered differently per
    // transport, and the empty-content collapse below turned that into a
    // false "streamed only reasoning" error.
    if (request.reasoningPatch && typeof request.reasoningPatch === 'object') {
        Object.assign(body, request.reasoningPatch);
    }

    // Stream opt-in AFTER the reasoning patch so a patch key can never be
    // silently overwritten. stream_options asks OpenAI-compatible servers for
    // the final usage chunk; servers that reject the knob are retried
    // buffered in sendProviderRequest (400/422 degrade).
    if (streamRequested(request)) {
        if (format !== 'google') body.stream = true;
        if (format === 'chat_completions') body.stream_options = { include_usage: true };
    }

    return { url, headers, body };
}

function contentToText(content) {
    return typeof content === 'string'
        ? content
        : (Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('') : '');
}

function toGeminiParts(content) {
    if (typeof content === 'string') return content ? [{ text: content }] : [];
    if (!Array.isArray(content)) return [];
    return content.map(part => {
        if (part?.type === 'text') return { text: part.text };
        const url = part?.image_url?.url || '';
        const commaIndex = url.indexOf(',');
        if (url.startsWith('data:') && commaIndex !== -1) {
            const header = url.slice(5, commaIndex);
            const mimeMatch = header.match(/^image\/(png|jpeg|jpg|webp|gif)\b/i);
            const mimeType = mimeMatch
                ? `image/${mimeMatch[1].toLowerCase() === 'jpg' ? 'jpeg' : mimeMatch[1].toLowerCase()}`
                : 'image/png';
            return { inlineData: { mimeType, data: url.slice(commaIndex + 1) } };
        }
        return url ? { text: `[image: ${url}]` } : { text: '' };
    }).filter(part => part.text || part.inlineData);
}

function parseGeminiResponseJs(data) {
    const texts = [];
    const thoughts = [];
    const candidates = data?.candidates;
    if (Array.isArray(candidates)) {
        for (const candidate of candidates) {
            const parts = candidate?.content?.parts;
            if (!Array.isArray(parts)) continue;
            for (const part of parts) {
                if (typeof part?.text !== 'string' || !part.text) continue;
                if (part.thought) thoughts.push(part.text);
                else texts.push(part.text);
            }
        }
    }
    return { text: texts.join('\n').trim(), reasoning: thoughts.join('\n').trim() };
}

function toAnthropicContent(content) {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (!Array.isArray(content)) return [];
    return content.map(part => {
        if (part?.type === 'text') return { type: 'text', text: part.text };
        const url = part?.image_url?.url || '';
        const commaIndex = url.indexOf(',');
        if (url.startsWith('data:') && commaIndex !== -1) {
            const header = url.slice(5, commaIndex);
            const mimeMatch = header.match(/^image\/(png|jpeg|webp|gif)\b/i);
            const mediaType = mimeMatch ? `image/${mimeMatch[1].toLowerCase()}` : 'image/png';
            return { type: 'image', source: { type: 'base64', media_type: mediaType, data: url.slice(commaIndex + 1) } };
        }
        return { type: 'image', source: { type: 'url', url } };
    });
}

function parseProviderErrorBody(raw) {
    try {
        const parsed = raw ? JSON.parse(raw) : {};
        const message = parsed?.error?.message || parsed?.error?.error?.message || parsed?.message || parsed?.detail;
        return typeof message === 'string' ? message.trim().slice(0, 300) : '';
    } catch {
        return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    }
}

function extractTokenUsageJs(data) {
    const usage = data && data.usage;
    if (usage && typeof usage === 'object') {
        const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
        const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
        const total = Number(usage.total_tokens ?? prompt + completion) || 0;
        if (!prompt && !completion && !total) return undefined;
        return { promptTokens: prompt, completionTokens: completion, totalTokens: total || prompt + completion };
    }
    const meta = data && data.usageMetadata;
    if (meta && typeof meta === 'object') {
        const prompt = Number(meta.promptTokenCount ?? 0) || 0;
        const completion = Number(meta.candidatesTokenCount ?? 0) || 0;
        const total = Number(meta.totalTokenCount ?? prompt + completion) || 0;
        if (!prompt && !completion && !total) return undefined;
        return { promptTokens: prompt, completionTokens: completion, totalTokens: total || prompt + completion };
    }
    return undefined;
}

/**
 * Why the model stopped, as the provider's OWN vocabulary — the renderer
 * normalizes it (utils/finishReason.ts). Returns undefined when the body
 * carried no signal, which is deliberately distinct from a value: a gateway
 * that omits the field must not be read as "stopped cleanly" nor as a
 * truncation. Four shapes because the bridge serves all four wire formats.
 */
function extractStopReasonJs(data) {
    if (!data || typeof data !== 'object') return undefined;
    const chat = data.choices && data.choices[0] && data.choices[0].finish_reason;
    if (typeof chat === 'string' && chat) return chat;
    if (typeof data.stop_reason === 'string' && data.stop_reason) return data.stop_reason;
    const status = typeof data.status === 'string' ? data.status.toLowerCase() : '';
    if (status === 'incomplete') {
        const why = data.incomplete_details && data.incomplete_details.reason;
        return typeof why === 'string' && why ? why : 'max_output_tokens';
    }
    if (status && status !== 'completed') return status;
    const cand = data.candidates && data.candidates[0];
    if (cand && typeof cand.finishReason === 'string' && cand.finishReason) return cand.finishReason;
    return undefined;
}

/** Same signal, recovered from accumulated SSE text for a streamed turn.
 *  finish_reason arrives on the final chunk of each choice, so the LAST
 *  occurrence wins; a stream that never emitted one returns undefined. */
function extractStopReasonFromSse(raw) {
    if (typeof raw !== 'string' || !raw) return undefined;
    let found;
    const re = /"finish_reason"\s*:\s*"([^"]+)"/g;
    let match;
    while ((match = re.exec(raw)) !== null) if (match[1]) found = match[1];
    if (found) return found;
    const anthropic = /"stop_reason"\s*:\s*"([^"]+)"/g;
    while ((match = anthropic.exec(raw)) !== null) if (match[1]) found = match[1];
    if (found) return found;
    // Responses-format stream: the terminal event is response.completed /
    // response.incomplete carrying a "status" field, never finish_reason —
    // without this scan desktop silently under-reported the one signal this
    // bridge exists to catch. Mirror extractStopReasonJs: incomplete reads
    // incomplete_details.reason, defaulting to the truncation token.
    if (/"status"\s*:\s*"incomplete"/.test(raw)) {
        const why = /"incomplete_details"\s*:\s*\{[^}]*"reason"\s*:\s*"([^"]+)"/.exec(raw);
        return why && why[1] ? why[1] : 'max_output_tokens';
    }
    return undefined;
}

/**
 * Consume a streaming provider response: parse SSE deltas as they land, push
 * each one to the renderer over `provider:chunk` (the live paint), and
 * accumulate the final {text, reasoning, toolCalls, usage}. Returns
 * sawData:false when the body carried no SSE frames at all — a provider that
 * ignored stream:true and answered with one plain JSON body — so the caller
 * can fall back to the buffered parse of `raw` instead of losing the answer.
 */
async function consumeProviderStream(response, request, sender) {
    const parser = createSseParser(request.config.apiFormat);
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let text = '';
    let reasoning = '';
    let raw = '';
    let terminal = false;
    // A mid-stream error event ends the body: the provider said it failed, so the
    // caller must not read the empty text as a complete answer (AUDIT L-5). The
    // old `else reasoning += ev.delta` also appended every unknown event to the
    // reasoning channel, including this one.
    let streamError = null;
    const emit = (ev) => {
        if (ev.type === 'error') {
            streamError = { message: ev.message || 'the provider reported an error mid-stream', status: ev.status };
            return;
        }
        if (ev.type === 'text') text += ev.delta;
        else if (ev.type === 'reasoning') reasoning += ev.delta;
        else return;
        try {
            if (sender && !sender.isDestroyed()) {
                sender.send('provider:chunk', { requestId: request.requestId, type: ev.type, delta: ev.delta });
            }
        } catch { /* window gone mid-stream */ }
    };
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunkText = decoder.decode(value, { stream: true });
            raw += chunkText;
            const out = parser.push(chunkText);
            out.events.forEach(emit);
            if (out.done) { terminal = true; break; }
        }
        if (!terminal) {
            // Trailing decode() with no `{stream:true}`: TextDecoder holds back
            // an INCOMPLETE multi-byte sequence at the end of the body. Any
            // final character whose bytes straddled the last chunk boundary (a
            // 3-byte '€', an emoji — very common as the last character of a
            // model reply) stayed in the decoder's buffer and was never pushed
            // to the parser, so the painted text and the accumulated answer
            // were both missing it. Flushing here is what makes the last
            // character appear; parser.finish() below still runs either way.
            const tail = decoder.decode();
            if (tail) {
                raw += tail;
                parser.push(tail).events.forEach(emit);
            }
        }
    } finally {
        try { await reader.cancel(); } catch { /* already closed */ }
    }
    const fin = parser.finish();
    fin.events.forEach(emit);
    return {
        text, reasoning,
        toolCalls: fin.toolCalls,
        usage: fin.usage,
        sawData: terminal || fin.sawData,
        raw,
        stopReason: extractStopReasonFromSse(raw),
        ...(streamError ? { error: streamError } : {}),
    };
}

async function sendProviderRequest(request, sender) {
    const { url, headers, body } = providerRequestDetails(request);
    const controller = new AbortController();
    // 300s — matches the browser's stream budget (STREAM_TIMEOUT_MS). The old
    // 120s cap hard-aborted legitimate long reasoning streams on desktop that
    // survive in the browser.
    let timeout = setTimeout(() => controller.abort(), PROVIDER_REQUEST_TIMEOUT_MS);
    // Re-arm the SAME controller's guard when a new phase begins (stream
    // drain, body read, degrade re-fetch) so each phase gets a full 300s.
    const armBodyPhase = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(), PROVIDER_REQUEST_TIMEOUT_MS);
    };
    if (request.requestId) activeProviderRequests.set(request.requestId, controller);
    let response;
    let streamActive = streamRequested(request);
    let raw = null;
    let data = {};
    // Cancellation + timeout stay registered through the BODY phase. The
    // old structure ran both down in a finally the moment HEADERS arrived, so
    // a stalled response.text() hung forever, un-abortable, and
    // cancelProviderChat returned false for the whole body phase
    // (deep-dive ✅ :530-533,573). Everything await-able lives inside this
    // try; the outer finally releases the controller once the bytes are in.
    try {
        response = await fetchUpstream(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (!response.ok && (request.jsonMode || request.jsonSchema) && (response.status === 400 || response.status === 422) && body.response_format) {
            // Degrade chain mirroring the renderer: json_schema → json_object → none.
            const fallbackBody = { ...body };
            if (body.response_format.type === 'json_schema' && request.jsonMode) {
                fallbackBody.response_format = { type: 'json_object' };
            } else {
                delete fallbackBody.response_format;
            }
            armBodyPhase();
            response = await fetchUpstream(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(fallbackBody),
                signal: controller.signal,
            });
            if (!response.ok && (response.status === 400 || response.status === 422) && fallbackBody.response_format) {
                delete fallbackBody.response_format;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(fallbackBody),
                    signal: controller.signal,
                });
            }
        }
        if (streamActive && !response.ok && (response.status === 400 || response.status === 422)) {
            let activeBody = { ...body };
            if (activeBody.stream_options) {
                delete activeBody.stream_options;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(activeBody),
                    signal: controller.signal,
                });
            }
            if (!response.ok && (response.status === 400 || response.status === 422) && activeBody.include_reasoning !== undefined) {
                delete activeBody.include_reasoning;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(activeBody),
                    signal: controller.signal,
                });
            }
            if (!response.ok && (response.status === 400 || response.status === 422) && activeBody.temperature !== undefined && (activeBody.reasoning || activeBody.thinking || activeBody.reasoning_effort)) {
                delete activeBody.temperature;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(activeBody),
                    signal: controller.signal,
                });
            }
            if (!response.ok && (response.status === 400 || response.status === 422)) {
                // Some OpenAI-compatible gateways reject stream —
                // retry once buffered so the chat still answers (no live paint).
                const retryBody = { ...activeBody };
                delete retryBody.stream;
                delete retryBody.stream_options;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(retryBody),
                    signal: controller.signal,
                });
                streamActive = false;
            }
        }
        if (!streamActive && !response.ok && (response.status === 400 || response.status === 422) && body.include_reasoning !== undefined) {
            const retryBody = { ...body };
            delete retryBody.include_reasoning;
            armBodyPhase();
            response = await fetchUpstream(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(retryBody),
                signal: controller.signal,
            });
        }
        if (!streamActive && !response.ok && (response.status === 400 || response.status === 422) && body.temperature !== undefined && (body.reasoning || body.thinking || body.reasoning_effort)) {
            const retryBody = { ...body };
            delete retryBody.temperature;
            armBodyPhase();
            response = await fetchUpstream(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(retryBody),
                signal: controller.signal,
            });
        }
        if (streamActive && response.ok && response.body && request.requestId && sender
            && policy.isEventStreamResponse(response)) {
            armBodyPhase();
            const streamOut = await consumeProviderStream(response, request, sender);
            if (streamOut.error) {
                // Surface it as a real failure with the provider's own words; the
                // renderer's classifier already knows how to read `status`.
                throw Object.assign(new Error(streamOut.error.message), {
                    ...(streamOut.error.status !== undefined ? { status: streamOut.error.status } : {}),
                });
            }
            if (streamOut.sawData) {
                // NORMALIZE, and never substitute `{}`.
                //
                // sseParser stores the provider's RAW usage (snake_case), and
                // the renderer's only guard is falsiness — so a snake_case
                // object passed straight through, and `0 + undefined` in
                // mergeTokenUsage produced NaN for the whole run ledger.
                // Executed against the real bridge: Session Usage rendered "—"
                // for every desktop run, and worse, `estimateCostUsd(NaN) ?? 0`
                // made shouldSkipRemaining() always false — so the
                // per-debate `debateCostCapUsd` money guard NEVER FIRED on
                // desktop. A spend limit the user set was silently inert.
                //
                // extractTokenUsageJs is the same normalizer the BUFFERED path
                // already used, and it returns undefined (not {}) when a
                // provider reports no usage — which is the value the renderer's
                // falsiness guard is actually written for.
                const streamUsage = extractTokenUsageJs({ usage: streamOut.usage });
                if (streamOut.toolCalls.length > 0) {
                    return {
                        text: streamOut.text,
                        reasoning: streamOut.reasoning,
                        usage: streamUsage,
                        finishReason: streamOut.stopReason,
                        toolCalls: streamOut.toolCalls,
                        assistantMessage: {
                            role: 'assistant',
                            content: streamOut.text || '',
                            tool_calls: streamOut.toolCalls.map((c, i) => ({
                                id: c.id || `call_${i}`,
                                type: 'function',
                                function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) },
                            })),
                        },
                    };
                }
                return { text: streamOut.text, reasoning: streamOut.reasoning, usage: streamUsage, finishReason: streamOut.stopReason };
            }
            // Provider ignored stream:true and answered with one JSON body —
            // feed the accumulated raw text into the buffered parse below.
            raw = streamOut.raw;
        }
        if (raw === null) {
            armBodyPhase();
            raw = await response.text();
        }
        try { data = raw ? JSON.parse(raw) : {}; } catch { /* handled by fallback below */ }

        if (response.ok && (request.jsonMode || request.jsonSchema) && body.response_format) {
            const message = data?.choices?.[0]?.message || {};
            const split = policy.splitChatContentPayload(message.content);
            const content = split.text;
            const reasoning = policy.mergeReasoningParts([
                policy.extractReasoningFields(message), split.reasoning,
            ], '\n');
            if (!content && !reasoning) {
                const fallbackBody = { ...body };
                delete fallbackBody.response_format;
                armBodyPhase();
                response = await fetchUpstream(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(fallbackBody),
                    signal: controller.signal,
                });
                raw = await response.text();
                try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
            }
        }
    } finally {
        clearTimeout(timeout);
        if (request.requestId) activeProviderRequests.delete(request.requestId);
    }

    if (!response.ok) {
        const error = new Error(parseProviderErrorBody(raw) || (response.status === 401
            ? 'Invalid API key. Check your provider settings.'
            : response.status === 403
                ? 'Access denied. Check your provider permissions or credits.'
                : response.status === 429
                    ? 'Rate limit reached. Please wait and try again.'
                    : response.status >= 500
                        ? 'Provider server error. Try again later.'
                        : `Provider request failed (${response.status}).`));
        error.status = response.status;
        throw error;
    }

    let text = '';
    let reasoning = '';
    if (request.config.apiFormat === 'messages') {
        text = Array.isArray(data.content)
            ? data.content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
            : data.text || '';
        // Anthropic chain of thought arrives as `thinking` content blocks
        // (only when the request enabled extended thinking); redacted blocks
        // are surfaced as a marker so the user knows thinking was withheld.
        if (Array.isArray(data.content)) {
            const thinkingBlocks = data.content
                .filter(block => block?.type === 'thinking' && typeof block?.thinking === 'string' && block.thinking.trim())
                .map(block => block.thinking.trim());
            if (data.content.some(block => block?.type === 'redacted_thinking')) {
                thinkingBlocks.push('[Thinking redacted by provider]');
            }
            reasoning = thinkingBlocks.join('\n');
        }
    } else if (request.config.apiFormat === 'responses') {
        if (data.output_text) text = data.output_text;
        if (!text && Array.isArray(data.output)) {
            text = data.output.flatMap(item => item?.content || [])
                .filter(block => block?.type === 'output_text').map(block => block.text).join('\n');
        }
        // OpenAI Responses API reasoning arrives as `output` items of type
        // `reasoning` (full text in `content`, public summary in `summary`).
        if (Array.isArray(data.output)) {
            const reasoningParts = data.output
                .filter(item => item?.type === 'reasoning')
                .flatMap(item => [
                    ...(Array.isArray(item?.content) ? item.content.filter(block => block?.type === 'output_text' && typeof block?.text === 'string').map(block => block.text) : []),
                    ...(Array.isArray(item?.summary) ? item.summary.filter(block => block?.type === 'summary_text' && typeof block?.text === 'string').map(block => block.text) : []),
                ]);
            reasoning = reasoningParts.join('\n');
        }
    } else if (request.config.apiFormat === 'google') {
        const parsed = parseGeminiResponseJs(data);
        text = parsed.text;
        reasoning = parsed.reasoning;
    } else {
        const message = data.choices?.[0]?.message || {};
        const split = policy.splitChatContentPayload(message.content);
        text = split.text;
        // Use the same structured reader as browser/SSE: empty aliases fall
        // through, co-populated detail arrays survive, thinking content blocks
        // never become visible answer text, and tool calls do not short-circuit.
        reasoning = policy.mergeReasoningParts([
            policy.extractReasoningFields(message), split.reasoning,
        ], '\n');
        if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            const toolCalls = message.tool_calls.map((tc, i) => {
                let args;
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
            return {
                text,
                reasoning,
                usage: extractTokenUsageJs(data),
                finishReason: extractStopReasonJs(data),
                toolCalls,
                assistantMessage: {
                    role: 'assistant',
                    content: text || '',
                    tool_calls: message.tool_calls,
                },
            };
        }
    }
    // NEVER substitute reasoning for content. A model that thinks without
    // emitting a final message genuinely returned no text; relabeling its
    // CoT as the answer makes the renderer's pure-echo guard (reasoning ==
    // content) fire a false "streamed only its reasoning" error on desktop
    // for turns that localhost renders fine.
    return { text, reasoning, usage: extractTokenUsageJs(data), finishReason: extractStopReasonJs(data) };
}

module.exports = {
    activeProviderRequests,
    fetchUpstream,
    sendDiscoverRequest,
    sendProviderRequest,
};
