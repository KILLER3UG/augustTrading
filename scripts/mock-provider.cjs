/**
 * mock-provider: a small AI provider on this computer (OpenAI chat completions), so that the app's chat can be tested
 * in a browser without a key.
 *   node scripts/mock-provider.cjs            # port 8787
 *   node scripts/mock-provider.cjs 8899       # another port
 * Settings → Providers: apiFormat chat_completions, baseUrl http://127.0.0.1:8787/v1, apiKey mock-key, model mock-mini.
 */

const http = require('http');

const PORT = Number(process.argv[2] || 8787);
const MODEL = 'mock-mini';

/**
 * With `MOCK_TOOL_CALL=1` or --tool-call, the mock can call a tool. Desk tools run only when a model asks for them.
 * Without the flag every answer is plain text.
 */
const TOOL_SCENARIO = process.env.MOCK_TOOL_CALL === '1' || process.argv.includes('--tool-call');
const TOOL_NAME = process.env.MOCK_TOOL_NAME || 'skill_write';
/** How many scripted calls this process has emitted — the index into a
 *  MOCK_SKILL_ARGS sequence (see toolScenario). */
let scriptedCalls = 0;

const DEFAULT_SKILL_ARGS = {
    slug: 'probe-session-open-fade-short',
    name: 'Session-open fade short',
    description: 'Use this skill whenever price rallies into the first fifteen minutes of the US session and stalls at the open high. Do NOT use for a trending open.',
    body: [
        '## When to use',
        '',
        'Price rallies into the first fifteen minutes of the US session and stalls at the open high.',
        '',
        '## Steps',
        '',
        '1. Mark the US session-open high on 15m.',
        '2. Refuse longs under it until a close takes it out.',
        '3. Short a reclaim failure with the stop above that high.',
        '',
        '## Verification',
        '',
        'The open high held twice on closing prices.',
    ].join('\n'),
};

/** The tool call for this request, or null for a plain answer. `MOCK_SKILL_ARGS` replaces the arguments, as JSON. */
function toolPayload(content) {
    const text = String(content == null ? '' : content);
    const header = text.indexOf('### TOOL RESULT:');
    if (header < 0) return text;
    const lineEnd = text.indexOf('\n', header);
    if (lineEnd < 0) return text;
    const rest = text.slice(lineEnd + 1);
    const end = rest.indexOf('\n<<<AUGUST-UNTRUSTED END');
    return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

function toolScenario(body) {
    // Only a user message with PROBE_TOOL_ROUND starts a tool call, and only when it is the last one. The app sends
    // messages of its own in the user role, and those must get a plain answer.
    const allMsgs = Array.isArray((body && body.messages) || []) ? (body && body.messages) || [] : [];
    const lastUserMsg = [...allMsgs].reverse().find((m) => m && m.role === 'user');
    const lastUserText = typeof (lastUserMsg && lastUserMsg.content) === 'string'
        ? lastUserMsg.content
        : JSON.stringify((lastUserMsg && lastUserMsg.content) || '');
    const marked = lastUserText.includes('PROBE_TOOL_ROUND');
    // Never without the mark: August runs other model calls in the background.
    if (!marked) return null;
    if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    // Once per turn. The app calls back with the tool's result, and a second call would loop. Only results after the
    // last user message count, so a later turn can call a tool again.
    const lastUser = msgs.map(x => (x && x.role) || '').lastIndexOf('user');
    const results = msgs.slice(lastUser + 1).filter(x => x && x.role === 'tool');
    let args = DEFAULT_SKILL_ARGS;
    if (process.env.MOCK_SKILL_ARGS) {
        try {
            const parsed = JSON.parse(process.env.MOCK_SKILL_ARGS);
            // With a list of arguments, each call takes the next entry.
            args = Array.isArray(parsed)
                ? parsed[Math.min(scriptedCalls, parsed.length - 1)]
                : parsed;
        } catch { /* keep the default */ }
    }
    let name = TOOL_NAME;
    // An entry can name its own tool in `__tool`.
    if (args && typeof args === 'object' && !Array.isArray(args) && typeof args.__tool === 'string') {
        name = args.__tool;
        const rest = { ...args };
        delete rest.__tool;
        args = rest;
    }
    if (name === 'skill_write') {
        const index = results.find(x => toolPayload(x.content).includes('"skills":'));
        const read = results.find(x => /^# .*\nName:/.test(toolPayload(x.content)));
        const written = results.find(x => /"saved":true|skill_write rejected:/.test(toolPayload(x.content)));
        if (written) return null;
        if (!index) {
            name = 'skill_index';
            args = {};
        } else {
            const existing = JSON.parse(toolPayload(index.content)).skills.find(s => s.slug === args.slug);
            if (existing && !read) {
                name = 'skill_view';
                args = { skill: existing.slug };
            } else if (existing) {
                args = { ...args, if_version: String(read.content).match(/\nVersion: (\w+)/)?.[1] };
            }
        }
    } else if (results.length) return null;
    scriptedCalls += 1;
    return {
        model: MODEL,
        choices: [{
            index: 0,
            message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                    id: `call_${Date.now().toString(36)}`,
                    type: 'function',
                    function: { name, arguments: JSON.stringify(args) },
                }],
            },
            finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 40, completion_tokens: 40, total_tokens: 80 },
    };
}

const cors = (res, req) => {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    // Allow the headers that were asked for, because they differ by format (Authorization or x-api-key).
    res.setHeader('Access-Control-Allow-Headers',
        req.headers['access-control-request-headers'] || 'content-type, authorization, x-api-key');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    // Chrome needs this header when a page asks another port on this computer.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Vary', 'Origin, Access-Control-Request-Headers');
};

/** A reply that quotes the last user turn, so a browser check can tell WHICH
 *  message rendered where. */
const replyTo = (body) => {
    const msgs = Array.isArray(body && body.messages) ? body.messages : [];
    const lastUser = [...msgs].reverse().find(m => m && m.role === 'user');
    const raw = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
            ? (lastUser.content.find(p => p?.type === 'text')?.text ?? '')
            : '';
    const quoted = String(raw).replace(/\s+/g, ' ').trim().slice(0, 160);
    // The answer has a key-levels block, which `parseKeyLevels` removes from the shown text.
    const levels = [
        '```key-levels',
        'entry | 78250 | break of the session high',
        'stop | 77600 | below the shelf',
        'target | 79250 | prior high',
        '```',
    ].join(String.fromCharCode(10));
    return `MOCK REPLY for "${quoted}" — the desk is up, the feed is live, and this answer came from the local mock.` + String.fromCharCode(10, 10) + levels;
};

/**
 * A message with this mark gets a slow answer, for the checks that look while it still arrives. A normal one takes
 * about 60 ms.
 */
const SLOW_MARK = 'PROBE_SLOW_STREAM';
const SLOW_FILLER = 'The desk is up and the feed is live, so this sentence keeps '
    + 'arriving token by token while the trader reads the other surface. '.repeat(9);

/**
 * A message with the clock mark first gets slow reasoning text, so that "Thinking · Ns" stays long enough to switch
 * pages.
 */
/** A slow answer with markdown, to check that bold, lists and tables show while they arrive. */
const MARKDOWN_MARK = 'PROBE_MARKDOWN_STREAM';
const MARKDOWN_REPLY = [
    '## Bias into the reclaim',
    '',
    '**Long** into the reclaim, stop below the shelf. The `key-levels` block',
    'below is the receipt, not a second opinion.',
    '',
    '- Entry: 84,210',
    '- Stop: 83,100',
    '- Target: 87,900',
    '',
    '| Level | Price | Note |',
    '| --- | --- | --- |',
    '| Entry | 84,210 | break of the session high |',
    '| Stop | 83,100 | below the shelf |',
    '',
    'Risk is **2.1%** of equity, and the invalidation is a close back under',
    'the shelf. That is the whole plan.',
].join(String.fromCharCode(10));

const REASONING_MARK = 'PROBE_REASONING_STREAM';
const REASONING_FILLER = 'The desk is checking structure, liquidity and the tape before it commits to a direction. '.repeat(20);

const stream = (res, text, delayMs = 12, reasoning = '') => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
    });
    // Chunk it: a single giant delta would never exercise the streaming rows.
    const words = text.split(' ');
    const reasoningWords = reasoning.split(' ').filter(Boolean);
    let i = 0;
    let r = 0;
    const tick = () => {
        if (res.writableEnded) return;
        // Reasoning first, as the providers that support it send it.
        if (r < reasoningWords.length) {
            const piece = reasoningWords.slice(r, r + 3).join(' ');
            r += 3;
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `${piece} ` } }] })}\n\n`);
            setTimeout(tick, 90);
            return;
        }
        if (i >= words.length) {
            res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        const piece = words.slice(i, i + 4).join(' ');
        i += 4;
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${piece} ` } }] })}\n\n`);
        setTimeout(tick, delayMs);
    };
    tick();
};

/**
 * A tool call in pieces, as a real provider streams it: id and name, parts of the arguments, `finish_reason:
 * "tool_calls"`, [DONE]. The app must put them together.
 */
const streamToolCall = (res, call) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
    });
    const frame = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    frame({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] } }] });
    const args = String(call.function.arguments || '');
    const SIZE = 24;
    for (let i = 0; i < args.length; i += SIZE) {
        frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + SIZE) } }] } }] });
    }
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    res.write('data: [DONE]\n\n');
    res.end();
};

// The tool receipts captured from follow-up requests (see the capture below).
const RECEIPTS = [];

const server = http.createServer((req, res) => {
    cors(res, req);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (req.url.endsWith('/models') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // `context_length` is how a provider states a model's window.
        res.end(JSON.stringify({ data: [{ id: MODEL, object: 'model', context_length: 131_072 }] }));
        return;
    }

    if (req.url.endsWith('/receipts') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(RECEIPTS));
        return;
    }
    if (!req.url.includes('/chat/completions')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `mock-provider: no route ${req.url}` } }));
        return;
    }

    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* keep the default */ }
        // Keep the tool results the app sends back, for /receipts. The chat folds them away, so a probe can't read them
        // from the page.
        try {
            const msgs = Array.isArray(body.messages) ? body.messages : [];
            // A result has only the call's id, so take the tool's name from the message that made the call.
            const idToName = new Map();
            for (const m of msgs) {
                if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
                    for (const c of m.tool_calls) {
                        if (c && c.id && c.function && typeof c.function.name === 'string') idToName.set(c.id, c.function.name);
                    }
                }
            }
            for (const m of msgs) {
                if (m && m.role === 'tool') {
                    RECEIPTS.push({
                        at: Date.now(),
                        name: (typeof m.name === 'string' && m.name)
                            || (typeof m.tool_call_id === 'string' ? idToName.get(m.tool_call_id) || m.tool_call_id : ''),
                        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
                    });
                }
            }
            if (RECEIPTS.length > 500) RECEIPTS.splice(0, RECEIPTS.length - 500);
        } catch { /* capture must never break the scripted answer */ }
        const scripted = toolScenario(body);
        if (scripted) {
            const call = scripted.choices[0].message.tool_calls[0];
            console.log(`[mock-provider] scripted ${call.function.name} call`);
            // A stream was asked for, so the tool call must come as a stream too.
            if (body.stream) { streamToolCall(res, call); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(scripted));
            return;
        }
        const text = replyTo(body);
        if (body.stream) {
            const serialized = JSON.stringify((body && body.messages) || []);
            const slow = serialized.includes(SLOW_MARK);
            const markdown = serialized.includes(MARKDOWN_MARK);
            const reasoning = serialized.includes(REASONING_MARK) ? REASONING_FILLER : '';
            if (slow) console.log('[mock-provider] slow-stream scenario');
            if (markdown) console.log('[mock-provider] markdown-stream scenario');
            if (reasoning) console.log('[mock-provider] reasoning-clock scenario');
            // 350 ms per piece for markdown, about 5 seconds in all, so that a probe can look while it arrives.
            stream(res, markdown ? MARKDOWN_REPLY : slow ? `${text} ${SLOW_FILLER}` : text, markdown ? 350 : (slow ? 90 : 12), reasoning);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            model: MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 40, total_tokens: 80 },
        }));
    });
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[mock-provider] http://127.0.0.1:${PORT}/v1  (model ${MODEL})${TOOL_SCENARIO ? '  TOOL-CALL SCENARIO ON' : ''}`);
});
