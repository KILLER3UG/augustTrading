import { defineConfig, type Plugin, type ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'http';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import dns from 'dns';
import { fileURLToPath } from 'url';
import * as process from 'process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import {
  chatMessagesToGemini,
  googleGenerateUrl,
  parseGeminiResponse,
  usesGoogleGeminiDiscovery,
} from './src/utils/googleGeminiFormat';
import { modelListUrls } from './src/utils/modelListRequest';
import {
    isLocalBaseUrl,
    normalizeProviderUrl,
    fetchFollowingSafeRedirects,
    assertSafeResolvedUrl,
} from './shared/providerAddress.cjs';
import {
    geminiThinkingParams,
    ANTHROPIC_API_VERSION,
    DEV_PROVIDER_PROXY_PATH,
    PROVIDER_REQUEST_TIMEOUT_MS,
    PROVIDER_STREAM_TIMEOUT_MS,
    PROVIDER_DISCOVERY_TIMEOUT_MS,
} from './shared/providerRequestPolicy.cjs';
import {
    extractReasoningFields,
    mergeReasoningParts,
    splitChatContentPayload,
    isEventStreamResponse,
    requestReasoningSideChannel,
} from './shared/reasoningFields.cjs';
import {
  anthropicCachedSystem,
  applyAnthropicCachePolicy,
  anthropicThinkingFields,
  canForceToolCall,
  dropUnsupportedClaudeParams,
} from './shared/claudeRequestPolicy.cjs';
import { anthropicConversation } from './shared/anthropicMessages.cjs';

// shared/*.cjs is used by this dev proxy, where Node reads it as it is, and by the app. The browser has no
// `module.exports`, so sharedProviderPolicyEsmInterop adds these names as ES exports.
const SHARED_POLICY_EXPORTS: Record<string, string[]> = {
  '/shared/providerAddress.cjs': [
    'hostAddresses',
    'isPrivateOrLoopbackHost',
    'isLinkLocalHost',
    'isPrivateOrReservedIp',
    'isSafeProviderTargetUrl',
    'isLocalBaseUrl',
    'normalizeProviderUrl',
    'assertSafeResolvedUrl',
    'fetchFollowingSafeRedirects',
    'PROVIDER_URL_PATH_SUFFIXES',
    'MAX_REDIRECT_HOPS',
  ],
  '/shared/providerRequestPolicy.cjs': [
    'geminiThinkingParams',
    'geminiThinkingBudget',
    'GEMINI_THINKING_BUDGETS',
    'GOOGLE_GEMINI_DEFAULT_BASE',
    'isGoogleGeminiBaseUrl',
    'ANTHROPIC_API_VERSION',
    'DEV_PROVIDER_PROXY_PATH',
    'OLLAMA_TAGS_PATH',
    'PROVIDER_REQUEST_TIMEOUT_MS',
    'PROVIDER_STREAM_TIMEOUT_MS',
    'PROVIDER_DISCOVERY_TIMEOUT_MS',
  ],
  '/shared/reasoningFields.cjs': [
    'classifyReasoningGateway',
    'requestReasoningSideChannel',
    'extractReasoningFields',
    'extractReasoningPayload',
    'mergeReasoningParts',
    'splitChatContentPayload',
    'isEventStreamResponse',
  ],
  '/shared/claudeRequestPolicy.cjs': [
    'isExtendedThinkingModel',
    'claudeModelTraits',
    'canForceToolCall',
    'claudeThinkingBudgetTokens',
    'anthropicShouldSendThinking',
    'anthropicThinkingFields',
    'claudeOutputCeiling',
    'dropUnsupportedClaudeParams',
    'anthropicCachedSystem',
    'applyAnthropicCachePolicy',
    'effectiveTemperature',
    'EXTENDED_THINKING_MODEL_RE',
    'MIN_EFFECTIVE_THINKING_TOKENS',
    'ANTHROPIC_DEFAULT_TEMPERATURE',
    'THINKING_BUDGET_FRACTIONS',
  ],
  '/shared/anthropicMessages.cjs': [
    'anthropicContentBlocks',
    'anthropicMessagesFromChat',
    'anthropicConversation',
    'anthropicToolCalls',
  ],
};

/**
 * The provider/MCP fetcher this dev proxy hands the shared redirect walker.
 * The walker owns the literal hop policy; this resolves each hop's NAME before
 * the socket opens and refuses an inward answer (DNS rebinding), the same
 * guard Electron main and the MCP host apply. `allowLoopback` keeps the
 * trader's own localhost model server working.
 */
/** A chat message as the renderer posts it to the dev proxy. */
type WireMessage = { role?: string; content?: string | WirePart[] | null };
/** One content part of a WireMessage (text or image_url). */
type WirePart = { type?: string; text?: string; image_url?: { url?: string } };

const fetchGuardedFor = (originalUrl: string) => async (target: string, init: RequestInit): Promise<Response> => {
  await assertSafeResolvedUrl(target, {
    allowLoopback: isLocalBaseUrl(originalUrl),
    lookup: (hostname: string, options: object) => dns.promises.lookup(hostname, options as dns.LookupAllOptions),
  });
  return fetch(target, init);
};

function sharedProviderPolicyEsmInterop(): Plugin {
  return {
    name: 'shared-provider-policy-esm',
    enforce: 'pre' as const,
    transform(code: string, id: string): { code: string; map: null } | null {
      const file = id.split('?')[0].replace(/\\/g, '/');
      const match = Object.entries(SHARED_POLICY_EXPORTS).find(([path]) => file.endsWith(path));
      if (!match) return null;
      return { code: `${code}\nexport { ${match[1].join(', ')} };\n`, map: null };
    },
  };
}

function devProviderProxy() {
  return {
    name: 'dev-provider-proxy',
    configureServer(server: ViteDevServer) {
      // Degrade chain shared with the renderer + Electron main:
      // json_schema → json_object (only when jsonMode was also asked) → none.
      const stepDownResponseFormat = (b: Record<string, unknown>, jsonMode?: unknown): void => {
        const rf = b.response_format as { type?: string } | undefined;
        if (rf?.type === 'json_schema' && jsonMode) b.response_format = { type: 'json_object' };
        else delete b.response_format;
      };
      server.middlewares.use(DEV_PROVIDER_PROXY_PATH, async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (req.method !== 'POST') return next();
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const config = request?.config || {};
          // Base-URL policy is the SHARED one (HTTPS/private-LAN host rule, no
          // credentials/query/fragment, endpoint-path suffix stripped). The
          // proxy used to carry its own copy, which stripped only FOUR path
          // suffixes where the desktop stripped six — so the same saved
          // provider normalized differently per transport and worked on one
          // runtime and not the other.
          const baseUrl = normalizeProviderUrl(config?.baseUrl);
          const apiKey = String(config.apiKey || '').trim();
          if (request.discover) {
            const isGemini = usesGoogleGeminiDiscovery(baseUrl, config.apiFormat);
            const isAnthropic = config.apiFormat === 'messages' && !isGemini;
            const discoverHeaders: Record<string, string> = {
              Accept: 'application/json',
            };
            if (isAnthropic) {
              discoverHeaders['x-api-key'] = apiKey;
              discoverHeaders['anthropic-version'] = ANTHROPIC_API_VERSION;
            } else if (!isGemini && apiKey && apiKey !== 'not-needed') {
              discoverHeaders.Authorization = `Bearer ${apiKey}`;
            }

            const candidateUrls = modelListUrls(baseUrl, isGemini, apiKey);

            let lastStatus = 0;
            let lastBody = '';
            let lastOk = false;

            for (const discoverUrl of candidateUrls) {
              try {
                const upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(discoverUrl), discoverUrl, {
                  method: 'GET',
                  headers: discoverHeaders,
                  signal: AbortSignal.timeout(PROVIDER_DISCOVERY_TIMEOUT_MS),
                });
                const text = await upstream.text();
                lastStatus = upstream.status;
                lastBody = text;
                lastOk = upstream.ok;
                if (upstream.ok || upstream.status !== 404) {
                  break;
                }
              } catch (err) {
                lastStatus = 500;
                lastBody = (err as { message?: string } | null | undefined)?.message || 'Discovery request failed';
                lastOk = false;
              }
            }

            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: lastOk, status: lastStatus, body: lastBody }));
            return;
          }
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          let url = '';
          let body: Record<string, unknown>;
          const messages = request.messages || [];
          if (config.apiFormat === 'chat_completions') {
            url = `${baseUrl}/chat/completions`;
            if (apiKey && apiKey !== 'not-needed') headers.Authorization = `Bearer ${apiKey}`;
            body = { model: config.selectedModel, messages: request.messages || [], max_tokens: request.maxTokens ?? 4096, temperature: request.temperature ?? 0.7 };
            if (request.jsonSchema && request.jsonSchema.schema) {
              // Pre-resolved by the renderer's jsonSchema capability class.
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
            requestReasoningSideChannel(config, body, request.reasoningEffort);
            dropUnsupportedClaudeParams(body);
          } else if (config.apiFormat === 'messages') {
            url = `${baseUrl}/messages`;
            if (apiKey) headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = ANTHROPIC_API_VERSION;
            const systemText = messages
              .filter((message: WireMessage) => message?.role === 'system')
              .map((message: WireMessage) => contentToText(message.content))
              .filter((text: string) => text.length > 0)
              .join('\n\n');
            const modelId = String(config.selectedModel || '');
            const displayName = String(config.name || '');
            const conversation = anthropicConversation({
              messages,
              tools: request.tools,
              toolChoice: request.toolChoice,
              canForceTool: canForceToolCall(modelId, displayName, config.thinkingCapable),
            });
            body = { model: config.selectedModel, max_tokens: request.maxTokens ?? 4096, ...conversation.fields };
            // Cache breakpoint on the stable system block (shared policy, O-58).
            // EVERY system row is joined, the same rule as the renderer and main:
            // keeping the first dropped the compaction digest / quick prefix.
            if (systemText) body.system = anthropicCachedSystem(systemText);
            body = applyAnthropicCachePolicy(body);
            // Thinking, effort and temperature come from the SHARED policy
            // module, identical to the renderer and desktop by construction.
            const thinkingFields = anthropicThinkingFields({
              modelId,
              displayName,
              capabilityOverride: config.thinkingCapable,
              maxTokens: request.maxTokens,
              temperature: request.temperature,
              jsonMode: request.jsonMode,
              reasoningEffort: request.reasoningEffort,
              toolContinuation: conversation.toolContinuation,
            });
            if (typeof thinkingFields.temperature === 'number') body.temperature = thinkingFields.temperature;
            if (thinkingFields.thinking) body.thinking = thinkingFields.thinking;
            if (thinkingFields.output_config) body.output_config = thinkingFields.output_config;
          } else if (config.apiFormat === 'responses') {
            url = `${baseUrl}/responses`;
            if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
            const responsesMessages = messages.filter((message: WireMessage) => message?.role !== 'system');
            const responsesSystemText = messages
              .filter((message: WireMessage) => message?.role === 'system')
              .map((message: WireMessage) => contentToText(message.content))
              .filter((text: string) => text.length > 0)
              .join('\n\n');
            body = {
              model: config.selectedModel,
              input: responsesMessages.map((message: WireMessage) => ({
                role: message.role,
                content: typeof message.content === 'string'
                  ? message.content
                  : (message.content || []).map((part: WirePart | null) => part?.type === 'text'
                    ? { type: 'input_text', text: part.text }
                    : { type: 'input_image', image_url: part?.image_url?.url || '' })
              })),
              ...(responsesSystemText ? { instructions: responsesSystemText } : {}),
              max_output_tokens: request.maxTokens ?? 4096,
              ...(request.reasoningPatch?.reasoning ? {} : { temperature: request.temperature ?? 0.7 }),
            };
          } else if (config.apiFormat === 'google') {
            url = googleGenerateUrl(baseUrl, config.selectedModel, apiKey, Boolean(request.stream));
            if (apiKey) headers['x-goog-api-key'] = apiKey;
            body = chatMessagesToGemini(messages, {
              maxTokens: request.maxTokens,
              temperature: request.temperature,
              jsonMode: request.jsonMode,
              model: config.selectedModel,
            }) as unknown as Record<string, unknown>;
            // Canonical Gemini thinking decision from the shared policy
            // (includeThoughts + 8192 budget; undefined under JSON mode),
            // so all three transports emit an identical thinkingConfig.
            {
              const geminiConfig = body.generationConfig as Record<string, unknown> | undefined;
              if (geminiConfig) {
                // The output cap is REQUIRED — Gemini bills thinking tokens
                // INSIDE maxOutputTokens, so an unclamped budget at or above
                // the cap is a hard 400. `chatMessagesToGemini` above already
                // produced a correctly clamped value via the 4-arg form; this
                // line was overwriting it with the raw ladder value.
                const geminiThinking = geminiThinkingParams(
                    request.jsonMode,
                    String(config.selectedModel || ''),
                    request.reasoningEffort,
                    request.maxTokens || 4096,
                );
                if (geminiThinking) geminiConfig.thinkingConfig = geminiThinking;
                else delete geminiConfig.thinkingConfig;
              }
            }
          } else {
            throw new Error('Unknown provider API format.');
          }
          // Reasoning knob for the dev proxy routes: the renderer translates
          // the composer's effort tier into wire fields (reasoningControls
          // capability classes) and sends them as reasoningPatch; merge them
          // into whatever body shape the format built. Absent ⇒ no change
          // (fail closed, same as the direct SDK path).
          if (request.reasoningPatch && typeof request.reasoningPatch === 'object') {
            Object.assign(body, request.reasoningPatch);
          }
          // Streaming (SSE) passthrough — used by streamChatRequest on localhost
          // so the renderer receives per-chunk deltas without CORS failures
          // (direct browser SDK calls are blocked by providers without CORS
          // headers, e.g. opencode). The renderer parses the SSE events.
          if (request.stream) {
            const streamBody: Record<string, unknown> = config.apiFormat === 'chat_completions'
              ? { ...body, stream: true, stream_options: { include_usage: true } }
              : config.apiFormat === 'google'
                ? { ...body }
                : { ...body, stream: true };
            const streamHeaders: Record<string, string> = {
              ...headers,
              Accept: 'text/event-stream',
              'Accept-Encoding': 'identity',
            };
            const clientAbort = new AbortController();
            const onClientClose = (): void => {
              if (!res.writableEnded) clientAbort.abort();
            };
            res.on('close', onClientClose);
            const upstreamSignal = AbortSignal.any([clientAbort.signal, AbortSignal.timeout(PROVIDER_STREAM_TIMEOUT_MS)]);
            let activeStreamBody: Record<string, unknown> = streamBody;
            let sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
            if (!sse.ok && (request.jsonMode || request.jsonSchema) && (sse.status === 400 || sse.status === 422) && activeStreamBody.response_format) {
              const fallbackBody = { ...activeStreamBody };
              stepDownResponseFormat(fallbackBody, request.jsonMode);
              activeStreamBody = fallbackBody;
              sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
              if (!sse.ok && (sse.status === 400 || sse.status === 422) && activeStreamBody.response_format) {
                const noRfBody = { ...activeStreamBody };
                delete noRfBody.response_format;
                activeStreamBody = noRfBody;
                sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
              }
            }
            if (!sse.ok && (sse.status === 400 || sse.status === 422) && activeStreamBody.stream_options) {
              const noStreamOpts = { ...activeStreamBody };
              delete noStreamOpts.stream_options;
              activeStreamBody = noStreamOpts;
              sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
            }
            if (!sse.ok && (sse.status === 400 || sse.status === 422) && activeStreamBody.include_reasoning !== undefined) {
              const noSideChannel = { ...activeStreamBody };
              delete noSideChannel.include_reasoning;
              activeStreamBody = noSideChannel;
              sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
            }
            if (!sse.ok && (sse.status === 400 || sse.status === 422) && activeStreamBody.temperature !== undefined && (activeStreamBody.reasoning || activeStreamBody.thinking || activeStreamBody.reasoning_effort)) {
              const noTempBody = { ...activeStreamBody };
              delete noTempBody.temperature;
              activeStreamBody = noTempBody;
              sse = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers: streamHeaders, body: JSON.stringify(activeStreamBody), signal: upstreamSignal });
            }
            if (!sse.ok || !sse.body) {
              const text = await sse.text();
              res.statusCode = sse.status;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: false, status: sse.status, body: text.slice(0, 2000), message: '', reasoning: '' }));
              return;
            }
            if (!isEventStreamResponse(sse)) {
              const jsonText = await sse.text();
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json');
              res.end(jsonText);
              return;
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Content-Encoding', 'identity');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.socket?.setNoDelay?.(true);
            res.flushHeaders?.();
            const reader = sse.body.getReader();
            const decoder = new TextDecoder();
            try {
              for (;;) {
                if (clientAbort.signal.aborted) {
                  await reader.cancel().catch(() => undefined);
                  break;
                }
                const { done, value } = await reader.read();
                if (done) break;
                const chunkText = decoder.decode(value, { stream: true });
                if (chunkText) {
                  res.write(chunkText);
                  (res as { flush?: () => void }).flush?.();
                }
              }
              const tail = decoder.decode();
              if (tail && !clientAbort.signal.aborted) {
                res.write(tail);
                (res as { flush?: () => void }).flush?.();
              }
            } catch (streamError) {
              // Mid-stream upstream failure: headers are already committed as
              // text/event-stream with a 200 status, so a JSON error body
              // would corrupt the stream and be silently dropped by the
              // renderer's SSE parser — the failure would look like a clean
              // completion. Emit an SSE error event instead; streamViaProxy
              // treats a chunk.error as a real failure and surfaces it.
              if (!clientAbort.signal.aborted && !res.writableEnded) {
                const message = streamError instanceof Error ? streamError.message : 'Provider stream interrupted.';
                res.write(`data: ${JSON.stringify({ error: { message, code: 'stream_interrupted' } })}\n\n`);
              }
            } finally {
              res.off?.('close', onClientClose);
              reader.releaseLock();
            }
            if (!res.writableEnded) res.end();
            return;
          }
          let activeBody: Record<string, unknown> = { ...body };
          let upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(activeBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
          if (!upstream.ok && (request.jsonMode || request.jsonSchema) && (upstream.status === 400 || upstream.status === 422) && activeBody.response_format) {
            const fallbackBody = { ...activeBody };
            stepDownResponseFormat(fallbackBody, request.jsonMode);
            activeBody = fallbackBody;
            upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(activeBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
            if (!upstream.ok && (upstream.status === 400 || upstream.status === 422) && activeBody.response_format) {
              const noRf = { ...activeBody };
              delete noRf.response_format;
              activeBody = noRf;
              upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(activeBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
            }
          }
          if (!upstream.ok && (upstream.status === 400 || upstream.status === 422) && activeBody.include_reasoning !== undefined) {
            const noSide = { ...activeBody };
            delete noSide.include_reasoning;
            activeBody = noSide;
            upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(activeBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
          }
          if (!upstream.ok && (upstream.status === 400 || upstream.status === 422) && activeBody.temperature !== undefined && (activeBody.reasoning || activeBody.thinking || activeBody.reasoning_effort)) {
            const noTemp = { ...activeBody };
            delete noTemp.temperature;
            activeBody = noTemp;
            upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(activeBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
          }
          let text = await upstream.text();
          if (upstream.ok && (request.jsonMode || request.jsonSchema) && activeBody.response_format) {
            try {
              const parsed = JSON.parse(text);
              const message = parsed?.choices?.[0]?.message || {};
              const split = splitChatContentPayload(message.content);
              const content = split.text;
              const reasoning = mergeReasoningParts([
                extractReasoningFields(message), split.reasoning,
              ], '\n');
              if (!content && !reasoning) {
                const fallbackBody = { ...activeBody };
                delete fallbackBody.response_format;
                upstream = await fetchFollowingSafeRedirects(fetchGuardedFor(url), url, { method: 'POST', headers, body: JSON.stringify(fallbackBody), signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS) });
                text = await upstream.text();
              }
            } catch { /* non-JSON output is handled by the client parser */ }
          }
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', 'application/json');
          let reasoning = '';
          let message = '';
          try {
            const parsed = JSON.parse(text);
            message = parsed.error?.message || parsed.error?.error?.message || parsed.message || parsed.detail || '';
            // Per-format chain-of-thought extraction (mirrors the renderer's
            // GenericProviderService helpers so the proxy's `reasoning` field
            // covers all three formats, not just chat_completions).
            if (config.apiFormat === 'messages') {
              reasoning = extractMessagesThinking(parsed.content);
            } else if (config.apiFormat === 'responses') {
              reasoning = extractResponsesReasoning(parsed.output);
            } else if (config.apiFormat === 'google') {
              reasoning = parseGeminiResponse(parsed).reasoning;
            } else {
              const message = parsed.choices?.[0]?.message || {};
              const split = splitChatContentPayload(message.content);
              reasoning = mergeReasoningParts([
                extractReasoningFields(message), split.reasoning,
              ], '\n');
            }
          } catch { /* provider returned non-JSON content */ }
          if (!message && !upstream.ok) message = text.replace(/\s+/g, ' ').trim().slice(0, 300);
          // Successful analysis responses can be larger than 2,000 characters;
          // truncating them produces invalid JSON in the renderer. Only cap
          // failed response bodies because they are diagnostic text.
          res.end(JSON.stringify({ ok: upstream.ok, status: upstream.status, body: upstream.ok ? text : text.slice(0, 2000), reasoning, message }));
        } catch (error) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          const message = error instanceof Error ? error.message : 'Provider proxy failed.';
          res.end(JSON.stringify({ ok: false, status: 502, message: `Provider proxy could not reach the configured endpoint: ${message}` }));
        }
      });
    },
  };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part: WirePart | null) => part?.type === 'text').map((part: WirePart) => part.text).join('');
}

function extractMessagesThinking(content: unknown): string {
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

function extractResponsesReasoning(output: unknown): string {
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

// Fix for a common issue with Node.js v17+ DNS resolution.
// This ensures 'localhost' resolves correctly.
dns.setDefaultResultOrder('verbatim');

// https://vitejs.dev/config/
export default defineConfig(() => {
  // package.json is the ONLY version source: expose it as
  // import.meta.env.PACKAGE_VERSION so the Sidebar + Settings "About" line
  // render the real app version (previously the define was missing entirely,
  // so the UI showed "August v" with no number).
  let pkgVersion = '0.0.0';
  try {
    pkgVersion = (JSON.parse(readFileSync(`${process.cwd()}/package.json`, 'utf8')) as { version?: string }).version || pkgVersion;
  } catch { /* build-time only; leave the placeholder */ }
  const bundledSkills: Array<{ slug: string; content: string }> = [];
  try {
    const skillsDir = `${process.cwd()}/skills`;
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const headPath = `${skillsDir}/${entry.name}/SKILL.md`;
        if (existsSync(headPath)) {
          bundledSkills.push({ slug: entry.name, content: readFileSync(headPath, 'utf8') });
        }
      }
    }
  } catch { /* bundled skills optional */ }
  return {
    base: './', // Crucial: relative paths for Electron
    define: {
      'import.meta.env.PACKAGE_VERSION': JSON.stringify(pkgVersion),
      '__APP_VERSION__': JSON.stringify(pkgVersion),
      '__AUGUST_BUNDLED_SKILLS__': JSON.stringify(bundledSkills),
    },
    plugins: [sharedProviderPolicyEsmInterop(), react(), tailwindcss(), devProviderProxy()],
    resolve: {
      alias: {
        // Mirrors tsconfig.json `paths` and scripts/repo-scan.cjs › PATH_ALIASES.
        // From this file, not the cwd, so a build run from another folder still resolves.
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      // Loopback only, and no host-header exemption: the dev provider proxy
      // forwards requests with the dev machine's network position, so it must
      // not be reachable from the LAN (AGENTS.md documents 127.0.0.1:3000).
      host: '127.0.0.1',
      port: Number(process.env.PORT) || 3000,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: {
        // Windows: a PDF opened by another app (reader/Explorer preview/
        // antivirus) locks the file, and chokidar crashes the whole dev
        // server with EBUSY trying to watch it (seen with the strategy PDFs
        // in "Pdf's Strategies"). PDFs are never HMR inputs — never watch
        // them. The globs keep Vite's default ignores (they are replaced,
        // not merged, when `ignored` is set).
        ignored: [
          '**/node_modules/**',
          '**/.git/**',
          // The Cargo workspace's build output (debug + release) runs to
          // gigabytes; crawling it starves the dev server until every module
          // request takes 30s+. No Rust artifact is ever an HMR input.
          '**/target/**',
          (path: string) => path.toLowerCase().endsWith('.pdf') || path.includes("Pdf's Strategies"),
        ],
      },
      // Development assets must never be served from a stale browser cache.
      // Vite HMR remains responsible for live updates while this also makes
      // hard refreshes reliably pick up the current source.
      headers: {
        'Cache-Control': 'no-store, max-age=0',
      },
    },
    build: {
      sourcemap: false,
      rollupOptions: {
        external: ['protobufjs/minimal.js'],
        output: {
          // Function-form manualChunks: the string form only matched the
          // package root, so `react-dom/client` (and react-dom's other
          // subpaths) escaped the vendor chunk and got hoisted into index —
          // the exact shared-module problem the old comment described.
          manualChunks(id) {
            // Package-precise match: a bare `node_modules/react` substring
            // also catches react-markdown / react-virtuoso / react-* cousins
            // and drags them into the eager vendor chunk. Match the package
            // dir boundary instead.
            //
            // react-virtuoso was re-added to this chunk by hand after that
            // boundary fix, which undid it for exactly one dependency: its
            // ONLY importer app-wide is src/components/journal/TradeLog.tsx,
            // reached through the lazy Journal surface — so ~150 KB of a
            // screen that is not open at boot sat in the modulepreloaded
            // eager set. Recharts has the same react dependency and is not
            // force-grouped, so the graph is proven fine without it.
            if (/node_modules\/(?:react|react-dom|scheduler)(?:\/|$)/.test(id)) {
              return 'vendor-react';
            }
            if (id.includes('node_modules/openai')) return 'vendor-ai';
            // The heavy analysis engine (trend/indicator detectors, the hybrid
            // packet engine, Monte Carlo, the backtesting engine and its
            // schemas) is only exercised by Full-analysis runs — group it so
            // the startup chunk stays lean and the engine caches independently
            // (the CI entry-chunk ratchet).
            const normalized = id.replace(/\\/g, '/');
            if (normalized.includes('/src/services/analysis/') || normalized.includes('/src/services/backtesting/') || normalized.includes('/src/services/validation/')) return 'desk-engine';
            if (normalized.includes('/src/schemas/')) return 'desk-schemas';
            // Harness optimization is reached through the desk-tool graph and
            // belongs with that engine, not in the shell bootstrap. Keeping it
            // in the existing engine chunk also avoids a circular service chunk.
            if (normalized.endsWith('/src/services/selfMod/harnessOptimization.ts')) return 'desk-engine';
            // What the engine reads of past learning. Otherwise it moves into the entry chunk.
            if (/\/src\/services\/learning\/(?:notebook|skills|insights|pastTrades|tradeRules|curatedMemory|memoryDream|recall|caseBook|deskReview|periodReviews)\//.test(normalized)) return 'desk-engine';
            // The same for the two startup services that go with it.
            if (/\/src\/services\/learning\/(?:GlobalLearningService|memoryOffload)\.ts$/.test(normalized)) return 'desk-engine';
            // Used by the engine and by the schemas. In the schemas' chunk it makes the bundler join about twenty small
            // startup files to the entry chunk, which then goes over its limit.
            if (normalized.endsWith('/src/utils/isRecord.ts')) return 'desk-engine';
            // With chatSessions, which the engine already pulls in. Otherwise it moves into the entry chunk.
            if (normalized.endsWith('/src/services/trade/chatThread.ts')) return 'desk-engine';
            if (id.includes('node_modules/technicalindicators')) return 'vendor-crypto';
            // zod is imported eagerly by the schema boundaries, but it changes
            // rarely — its own chunk keeps it out of the app-code hash so
            // schema tweaks don't invalidate the cached parsing bytes.
            if (id.includes('node_modules/zod')) return 'vendor-parsing';
            // NOTE: recharts + lightweight-charts intentionally have NO manual
            // chunk. A fixed 'vendor-charts' entry made rollup link the charts
            // chunk into vendor-react (shared-module hoisting), which put a
            // 363KB static import into the startup module graph and preloaded
            // it on every launch even though charts are only reachable through
            // lazy components (Journal, LiveMarket, VersionHistoryDashboard).
            // Without the entry they stay in their lazy consumer chunks.
            return undefined;
          },
        },
      },
    },
  };
});
