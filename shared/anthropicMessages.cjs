/**
 * anthropicMessages — the conversation half of an Anthropic `messages` request:
 * the app keeps its history OpenAI-shaped (`tool_calls`, `role:'tool'`), and
 * this maps it, the tool definitions and the answer's `tool_use` blocks across.
 * Shared by the renderer and the Vite dev proxy (dependency-free, served to the
 * browser through the interop plugin in vite.config.ts). The desktop's Rust
 * port is crates/august-core/src/anthropic_messages.rs; keep them in step.
 */

'use strict';
/* global module */

// ─── Messages and tools (Anthropic messages format) ─────────────────────────

/** Tool ids travel between providers in one chat; Anthropic refuses anything
 *  outside this set (`functions.quote:0`). Both halves of a pair map the same. */
const anthropicToolId = (id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'call_0';

/** @param {unknown} content @returns {Array<Record<string, any>>} */
function anthropicContentBlocks(content) {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    const blocks = [];
    for (const part of content) {
        if (part?.type === 'text') {
            // An empty text block is a 400.
            if (part.text) blocks.push({ type: 'text', text: part.text });
            continue;
        }
        const url = part?.image_url?.url || '';
        const comma = url.indexOf(',');
        if (url.startsWith('data:') && comma !== -1) {
            // Carry the real media type (JPEG/WebP screenshots were once sent as PNG).
            const mime = url.slice(5, comma).match(/^image\/(png|jpeg|webp|gif)\b/i);
            blocks.push({ type: 'image', source: { type: 'base64', media_type: `image/${mime ? mime[1].toLowerCase() : 'png'}`, data: url.slice(comma + 1) } });
        } else {
            blocks.push({ type: 'image', source: { type: 'url', url } });
        }
    }
    return blocks;
}

/** @param {unknown} raw @returns {Record<string, unknown>} */
function toolInputObject(raw) {
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * The app's OpenAI-shaped history → Anthropic `messages`. System rows are the
 * caller's (`system` is a top-level field). A tool call becomes a `tool_use`
 * block and its `role:'tool'` replies become `tool_result` blocks at the head
 * of ONE user message. Anthropic refuses a half pair, so a call nobody answered
 * is dropped and a result whose call was compacted away stays as plain text.
 *
 * @param {unknown} messages
 * @returns {Array<{ role: string, content: Array<Record<string, any>> }>}
 */
function anthropicMessagesFromChat(messages) {
    const rows = (Array.isArray(messages) ? messages : []).filter(m => m && m.role !== 'system');
    const out = [];
    let pendingResults = null;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.role === 'tool') {
            const text = typeof row.content === 'string' ? row.content : anthropicContentBlocks(row.content).map(b => b.text || '').join('');
            const block = text ? { type: 'text', text } : null;
            if (block) {
                if (pendingResults) pendingResults.push(block);
                else out.push({ role: 'user', content: [block] });
            }
            continue;
        }
        const content = anthropicContentBlocks(row.content);
        const calls = Array.isArray(row.tool_calls) ? row.tool_calls.filter(c => c?.function?.name) : [];
        if (row.role === 'assistant' && calls.length > 0) {
            const replies = new Map();
            let next = i + 1;
            for (; next < rows.length && rows[next].role === 'tool'; next++) {
                const id = anthropicToolId(rows[next].tool_call_id);
                if (!replies.has(id)) replies.set(id, rows[next]);
            }
            const answered = calls.filter(c => replies.has(anthropicToolId(c.id)));
            if (answered.length > 0) {
                for (const call of answered) {
                    content.push({ type: 'tool_use', id: anthropicToolId(call.id), name: call.function.name, input: toolInputObject(call.function.arguments) });
                }
                out.push({ role: 'assistant', content });
                const results = [];
                const orphans = [];
                for (let j = i + 1; j < next; j++) {
                    const id = anthropicToolId(rows[j].tool_call_id);
                    const reply = anthropicContentBlocks(rows[j].content);
                    if (replies.get(id) === rows[j] && answered.some(c => anthropicToolId(c.id) === id)) {
                        results.push({ type: 'tool_result', tool_use_id: id, ...(reply.length > 0 ? { content: reply } : {}) });
                    } else {
                        orphans.push(...reply);
                    }
                }
                pendingResults = [...results, ...orphans];
                out.push({ role: 'user', content: pendingResults });
                i = next - 1;
                continue;
            }
        }
        if (content.length === 0) continue;
        if (row.role === 'user' && pendingResults) {
            // Whatever the harness adds after the results belongs to the same turn.
            pendingResults.push(...content);
            continue;
        }
        pendingResults = null;
        out.push({ role: row.role, content });
    }
    return out;
}

/** Said to a model that cannot be forced to call a tool. */
const TOOL_FIRST_NOTE = 'Call at least one of the available tools before you answer.';

/**
 * Everything conversation-shaped in an Anthropic body: `messages`, `tools`,
 * `tool_choice`, and whether the request answers a tool call.
 *
 * Current Claude models refuse a forced call (`any`), and so does any model
 * while it thinks, so `required` becomes `auto` plus a written instruction
 * there. A history that holds tool blocks must still declare those tools, so a
 * words-only round names them and sets `tool_choice: none`.
 *
 * @param {{ messages: unknown, tools?: unknown, toolChoice?: unknown, canForceTool?: boolean }} input
 *   `canForceTool`: claudeRequestPolicy › `canForceToolCall`.
 * @returns {{ fields: { messages: Array<{ role: string, content: Array<Record<string, any>> }>, tools?: Array<Record<string, unknown>>, tool_choice?: { type: string } }, toolContinuation: boolean }}
 */
function anthropicConversation(input) {
    const messages = anthropicMessagesFromChat(input.messages);
    const last = messages[messages.length - 1];
    const toolContinuation = Boolean(last && last.role === 'user' && last.content.some(b => b.type === 'tool_result'));
    const tools = (Array.isArray(input.tools) ? input.tools : [])
        .filter(t => t?.function?.name)
        .map(t => ({
            name: t.function.name,
            description: t.function.description || '',
            input_schema: t.function.parameters && typeof t.function.parameters === 'object'
                ? { type: 'object', ...t.function.parameters }
                : { type: 'object', properties: {} },
        }));
    if (tools.length === 0) {
        const used = new Set();
        for (const m of messages) for (const b of m.content) if (b.type === 'tool_use') used.add(b.name);
        if (used.size === 0) return { fields: { messages }, toolContinuation };
        const stubs = [...used].sort().map(name => ({ name, description: 'Not available for this answer.', input_schema: { type: 'object', properties: {} } }));
        return { fields: { messages, tools: stubs, tool_choice: { type: 'none' } }, toolContinuation };
    }
    let type = input.toolChoice === 'none' ? 'none' : 'auto';
    if (input.toolChoice === 'required') {
        if (input.canForceTool) type = 'any';
        else if (last && last.role === 'user') last.content.push({ type: 'text', text: TOOL_FIRST_NOTE });
    }
    return { fields: { messages, tools, tool_choice: { type } }, toolContinuation };
}

/**
 * `tool_use` blocks of an Anthropic response, as the app's OpenAI-shaped calls.
 * @param {unknown} content
 * @returns {Array<{ id: string, type: 'function', function: { name: string, arguments: string } }>}
 */
function anthropicToolCalls(content) {
    return (Array.isArray(content) ? content : [])
        .filter(b => b?.type === 'tool_use' && b.name)
        .map((b, i) => ({ id: String(b.id || `call_${i}`), type: 'function', function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        anthropicContentBlocks,
        anthropicMessagesFromChat,
        anthropicConversation,
        anthropicToolCalls,
    };
}
