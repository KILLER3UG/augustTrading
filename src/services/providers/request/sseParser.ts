/**
 * Reads a stream in any of the four formats, for the dev proxy and the tests. The desktop app has its own in Rust
 * (crates/august-core/src/sse.rs).
 */

import type { ProviderConfig } from '../../../types/provider';
import { normalizeFinishReason, type FinishReason } from '../../../utils/finishReason';
import { createThinkingStreamGate } from '../../../utils/thinkingSplit';
import type { WireStreamChunk } from '../providerWireShapes';
import { providerError } from './errors';
import { deltaReasoning, deltaVisibleText, readWireBody } from './readAnswer';
import { StreamToolCallBuffer } from './streamToolCalls';
import type { ChatRequestOptions, ToolCall } from './types';

/** What one piece of the stream held. */
export interface BrowserSseParsedBatch {
    reasoningDeltas: string[];
    textDeltas: string[];
    readyToolCalls?: ToolCall[];
    orphanClose?: boolean;
    finishReason?: FinishReason;
    usagePayload?: unknown;
    error?: Error;
    done?: boolean;
}

const emptyBatch = (): BrowserSseParsedBatch => ({ reasoningDeltas: [], textDeltas: [] });

/** Some gateways send an error as a message of the stream. */
const streamError = (chunk: WireStreamChunk | null): Error | null => {
    if (!chunk || typeof chunk !== 'object') return null;
    const errObj = chunk.error && typeof chunk.error === 'object' ? chunk.error : null;
    const isErrorEvent = chunk.type === 'error' || chunk.type === 'response.failed';
    if (!chunk.error && !isErrorEvent) return null;
    const message = errObj?.message
        || errObj?.type
        || chunk.response?.error?.message
        || (typeof chunk.error === 'string' ? chunk.error : '')
        || `Provider stream error (${errObj?.code ?? 'unknown'})`;
    const code = errObj?.code ?? chunk.status;
    const isStatus = typeof code === 'number' || (typeof code === 'string' && /^\d{3}$/.test(code));
    return providerError(String(message), { status: errObj?.status ?? (isStatus ? Number(code) : undefined) });
};

/** Where the readers below put what they find. */
interface Sink {
    batch: BrowserSseParsedBatch;
    tools: StreamToolCallBuffer;
    /** Text that may still hold `<think>` tags. */
    addText: (rawText: string) => void;
    addReadyCalls: (calls: ToolCall[]) => void;
}

const readMessagesChunk = (chunk: WireStreamChunk, { batch, tools, addText, addReadyCalls }: Sink): void => {
    const index = chunk?.index ?? 0;
    const delta = chunk?.delta && typeof chunk.delta === 'object' ? chunk.delta : {};
    switch (chunk?.type) {
        case 'message_start':
            if (chunk.message?.usage) batch.usagePayload = { usage: chunk.message.usage };
            break;
        case 'content_block_start':
            if (chunk.content_block?.type === 'tool_use') {
                tools.pushFragment(index, { id: chunk.content_block.id || '', name: chunk.content_block.name || '' });
            }
            break;
        case 'content_block_delta':
            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                addText(delta.text);
            } else if (delta.type === 'thinking_delta' || delta.type === 'reasoning_delta') {
                const reasoning = typeof delta.thinking === 'string' ? delta.thinking : delta.text;
                if (typeof reasoning === 'string' && reasoning) batch.reasoningDeltas.push(reasoning);
            } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                tools.pushFragment(index, { argsDelta: delta.partial_json });
            }
            break;
        case 'content_block_stop': {
            const ready = tools.completeIndex(index);
            if (ready) addReadyCalls([ready]);
            break;
        }
        case 'message_delta':
            if (chunk.usage) batch.usagePayload = chunk;
            if (delta.stop_reason) batch.finishReason = normalizeFinishReason(delta.stop_reason);
            break;
        case 'message_stop':
            batch.done = true;
            break;
    }
};

const readResponsesChunk = (chunk: WireStreamChunk, { batch, tools, addText, addReadyCalls }: Sink): void => {
    const index = chunk?.output_index ?? 0;
    const delta = typeof chunk?.delta === 'string' ? chunk.delta : '';
    switch (chunk?.type) {
        case 'response.output_text.delta':
            addText(delta);
            break;
        case 'response.reasoning_summary_text.delta':
        case 'response.output_reasoning.text.delta':
        case 'response.reasoning_text.delta':
            if (delta) batch.reasoningDeltas.push(delta);
            break;
        case 'response.output_item.added':
            if (chunk.item?.type === 'function_call') {
                tools.pushFragment(index, { id: chunk.item.call_id || chunk.item.id || '', name: chunk.item.name || '' });
            }
            break;
        case 'response.function_call_arguments.delta':
            if (typeof chunk.delta === 'string') tools.pushFragment(index, { argsDelta: delta });
            break;
        case 'response.function_call_arguments.done':
        case 'response.output_item.done': {
            const ready = tools.completeIndex(index);
            if (ready) addReadyCalls([ready]);
            break;
        }
        case 'response.completed':
            if (chunk.response?.usage) batch.usagePayload = { usage: chunk.response.usage };
            if (chunk.response?.status) batch.finishReason = normalizeFinishReason(chunk.response.status);
            batch.done = true;
            break;
    }
};

const readGoogleChunk = (chunk: WireStreamChunk, { batch, addText }: Sink): void => {
    if (chunk?.usageMetadata) batch.usagePayload = chunk;
    const candidate = chunk?.candidates?.[0];
    if (candidate?.finishReason) batch.finishReason = normalizeFinishReason(candidate.finishReason);
    const parts = candidate?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
        if (!part || typeof part.text !== 'string' || !part.text) continue;
        if (part.thought === true) batch.reasoningDeltas.push(part.text);
        else addText(part.text);
    }
};

const readChatCompletionsChunk = (chunk: WireStreamChunk, { batch, tools, addText, addReadyCalls }: Sink): void => {
    if (chunk?.usage) batch.usagePayload = chunk;
    const choice = chunk?.choices?.[0];
    if (choice?.finish_reason) batch.finishReason = normalizeFinishReason(choice.finish_reason);
    if (choice?.message && !choice.delta) {
        // This gateway doesn't stream and sent the whole message as one piece.
        const whole = readWireBody('chat_completions', chunk);
        if (whole.reasoning) batch.reasoningDeltas.push(whole.reasoning);
        addText(whole.text);
        tools.push({ tool_calls: choice.message.tool_calls });
        return;
    }
    const delta = choice?.delta || {};
    addReadyCalls(tools.push(delta));
    const reasoning = deltaReasoning(delta);
    if (reasoning) batch.reasoningDeltas.push(reasoning);
    addText(deltaVisibleText(delta));
};

const CHUNK_READERS: Partial<Record<ProviderConfig['apiFormat'], (chunk: WireStreamChunk, sink: Sink) => void>> = {
    messages: readMessagesChunk,
    responses: readResponsesChunk,
    google: readGoogleChunk,
};

export const createBrowserSseParser = (apiFormat: ProviderConfig['apiFormat']) => {
    const readChunk = CHUNK_READERS[apiFormat] ?? readChatCompletionsChunk;
    const gate = createThinkingStreamGate();
    const tools = new StreamToolCallBuffer();
    /** The end of the stream so far, when it has no line break yet. */
    let unfinishedLine = '';
    /** The `data:` lines of one message that isn't complete yet. */
    let dataLines: string[] = [];
    let warnedAboutBadData = false;

    const handleChunk = (chunk: WireStreamChunk, batch: BrowserSseParsedBatch): void => {
        const error = streamError(chunk);
        if (error) {
            batch.error = error;
            batch.done = true;
            return;
        }
        readChunk(chunk, {
            batch,
            tools,
            addText: (rawText) => {
                if (!rawText) return;
                const gated = gate.push(rawText);
                if (gated.orphanClose) {
                    // The text before a lone `</think>` was thinking.
                    batch.orphanClose = true;
                    batch.reasoningDeltas.push(...batch.textDeltas);
                    batch.textDeltas.length = 0;
                }
                if (gated.thinking) batch.reasoningDeltas.push(gated.thinking);
                if (gated.visible) batch.textDeltas.push(gated.visible);
            },
            addReadyCalls: (calls) => {
                if (calls.length > 0) (batch.readyToolCalls ??= []).push(...calls);
            },
        });
    };

    /** False when it is no JSON, or not yet. */
    const tryHandleJson = (text: string, batch: BrowserSseParsedBatch): boolean => {
        let chunk: WireStreamChunk;
        try {
            chunk = JSON.parse(text);
        } catch {
            return false;
        }
        handleChunk(chunk, batch);
        return true;
    };

    /** An empty line ends a message. */
    const finishMessage = (batch: BrowserSseParsedBatch): void => {
        const data = dataLines.join('\n').trim();
        dataLines = [];
        if (!data) return;
        if (data === '[DONE]') {
            batch.done = true;
        } else if (!tryHandleJson(data, batch) && !warnedAboutBadData) {
            warnedAboutBadData = true;
            console.warn(`[ProxyStream] Dropping non-JSON SSE events (first seen: ${data.slice(0, 80)})`);
        }
    };

    const processLine = (rawLine: string, batch: BrowserSseParsedBatch): void => {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
            finishMessage(batch);
        } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
            const joined = dataLines.join('\n').trim();
            // Most messages are one line, so don't wait for the empty one.
            if (joined === '[DONE]') {
                dataLines = [];
                batch.done = true;
            } else if (/^[{[]/.test(joined) && tryHandleJson(joined, batch)) {
                dataLines = [];
            }
        } else if (dataLines.length === 0 && line.trimStart().startsWith('{')) {
            // Some gateways send plain JSON lines without `data:`.
            tryHandleJson(line, batch);
        }
    };

    return {
        push(textChunk: string): BrowserSseParsedBatch {
            const batch = emptyBatch();
            if (!textChunk) return batch;
            const lines = (unfinishedLine + textChunk).replace(/\r\n/g, '\n').split('\n');
            unfinishedLine = lines.pop() ?? '';
            while (lines.length > 0 && !batch.error) processLine(lines.shift() as string, batch);
            // After an error the rest stays, as if it had not been read.
            if (lines.length > 0) unfinishedLine = [...lines, unfinishedLine].join('\n');
            return batch;
        },
        flush(options?: Pick<ChatRequestOptions, 'onStreamToolCalls'>): BrowserSseParsedBatch {
            const batch = emptyBatch();
            const trailingLine = unfinishedLine;
            unfinishedLine = '';
            if (trailingLine) processLine(trailingLine, batch);
            if (!batch.error) finishMessage(batch);
            if (batch.error) return batch;
            const flushed = gate.flush();
            if (flushed.thinking) batch.reasoningDeltas.push(flushed.thinking);
            if (flushed.visible) batch.textDeltas.push(flushed.visible);
            tools.finish(options);
            return batch;
        },
    };
};
