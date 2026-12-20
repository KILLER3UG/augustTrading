/**
 * The signal method outside agents get, pinned.
 *
 *   1. The native Rust server (`crates/august-cli` › `august-mcp`) answers
 *      prompts/list, prompts/get and the signal lines of its instructions with
 *      EXACTLY the text in `tests/fixtures/mcpPrompts.golden.json`.
 *   2. The shipped skill (`agentClient/skills/august-signal/SKILL.md`) walks the
 *      same tools in the same order, and ships wherever the client ships.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

interface Golden {
    instructions: string[];
    prompts: unknown[];
    gets: Array<{ name: string; arguments: Record<string, string>; text?: string; error?: string }>;
}

const golden = JSON.parse(fs.readFileSync(path.join('tests', 'fixtures', 'mcpPrompts.golden.json'), 'utf8')) as Golden;

type Reply = { id: number; result?: { instructions?: string; prompts?: unknown[]; messages?: Array<{ content: { text: string } }> }; error?: { code: number; message: string } };

const session = (requests: unknown[]): Map<number, Reply> => {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const exe = ['release', 'debug']
        .map(p => path.join('target', p, `august-mcp${suffix}`))
        .find(p => fs.existsSync(p));
    // The bridge config points nowhere: prompts need no running desk.
    const out = exe
        ? spawnSync(exe, [], {
            input: `${requests.map(r => JSON.stringify(r)).join('\n')}\n`,
            encoding: 'utf8',
            env: { ...process.env, AUGUST_BRIDGE_CONFIG: path.join('tests', 'fixtures', 'no-such-bridge.json') },
            timeout: 20_000,
        })
        : spawnSync('cargo', ['run', '--quiet', '-p', 'august-cli', '--bin', 'august-mcp'], {
            input: `${requests.map(r => JSON.stringify(r)).join('\n')}\n`,
            encoding: 'utf8',
            env: { ...process.env, AUGUST_BRIDGE_CONFIG: path.join('tests', 'fixtures', 'no-such-bridge.json') },
            timeout: 60_000,
        });
    assert.equal(out.status, 0, out.stderr);
    return new Map(out.stdout.trim().split('\n').map(line => JSON.parse(line) as Reply).map(m => [m.id, m]));
};

/** The tools the procedure walks, in order. */
const PROCEDURE_TOOLS = ['get_market_packet', 'swing_structure', 'sr_zones', 'get_derivatives', 'derivatives_state', 'setup_replay', 'setup_base_rate', 'trade_math', 'emit_signal'];

const inOrder = (text: string, names: string[]): boolean => {
    let at = -1;
    for (const name of names) {
        const next = text.indexOf(name, at + 1);
        if (next < 0) return false;
        at = next;
    }
    return true;
};

describe('the MCP signal procedure', () => {
    const replies = session([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { jsonrpc: '2.0', id: 2, method: 'prompts/list' },
        ...golden.gets.map((g, i) => ({ jsonrpc: '2.0', id: 10 + i, method: 'prompts/get', params: { name: g.name, arguments: g.arguments } })),
    ]);

    it('the native Rust server lists the golden prompts, signal_procedure first', () => {
        assert.deepEqual(replies.get(2)?.result?.prompts, golden.prompts);
        assert.equal((golden.prompts[0] as { name: string }).name, 'signal_procedure');
    });

    it('every prompt text and refusal matches the golden file', () => {
        golden.gets.forEach((g, i) => {
            const reply = replies.get(10 + i);
            if (g.error !== undefined) {
                assert.equal(reply?.error?.code, -32602, g.name);
                assert.equal(reply?.error?.message, g.error);
            } else {
                assert.equal(reply?.result?.messages?.[0]?.content.text, g.text, `${g.name} ${JSON.stringify(g.arguments)}`);
            }
        });
    });

    it('the instructions carry the procedure in a few lines', () => {
        const lines = (replies.get(1)?.result?.instructions ?? '').split('\n');
        for (const line of golden.instructions) assert.ok(lines.includes(line), line);
        assert.ok(golden.instructions.length >= 3 && golden.instructions.length <= 5);
        assert.ok(inOrder(golden.instructions[0], PROCEDURE_TOOLS));
    });

    it('signal_procedure and analyze_symbol walk the tools in order and say to refuse', () => {
        for (const g of golden.gets.filter(x => x.name === 'signal_procedure' || x.name === 'analyze_symbol')) {
            if (!g.text) continue;
            assert.ok(inOrder(g.text, PROCEDURE_TOOLS), g.name);
            assert.match(g.text, /Refuse when the evidence is thin/);
            assert.match(g.text, /trigger, entry, stop \(the invalidation\), target/);
        }
    });
});

describe('the august-signal skill', () => {
    const file = path.join('agentClient', 'skills', 'august-signal', 'SKILL.md');
    const body = fs.readFileSync(file, 'utf8');

    it('has frontmatter (name, description), Steps and Pitfalls', () => {
        const front = /^---\n([\s\S]*?)\n---\n/.exec(body.replace(/\r\n/g, '\n'));
        assert.ok(front, 'frontmatter');
        assert.match(front[1], /^name: august-signal$/m);
        assert.match(front[1], /^description: \S.+$/m);
        assert.match(body, /^## Steps$/m);
        assert.match(body, /^## Pitfalls$/m);
    });

    it('walks the same tools as the MCP prompt, in the same order', () => {
        const steps = body.slice(body.indexOf('## Steps'), body.indexOf('## Pitfalls'));
        assert.ok(inOrder(steps, PROCEDURE_TOOLS));
        assert.match(steps, /[Rr]efuse/);
    });

    it('ships with the client: bundled as a resource and copied to <userData>/agent', () => {
        const conf = JSON.parse(fs.readFileSync(path.join('src-tauri', 'tauri.conf.json'), 'utf8')) as { bundle: { resources: Record<string, string> } };
        assert.equal(conf.bundle.resources['../agentClient/skills/august-signal/SKILL.md'], 'agentClient/skills/august-signal/SKILL.md');
        const runtime = fs.readFileSync(path.join('crates', 'august-runtime', 'src', 'agent_bridge.rs'), 'utf8');
        assert.match(runtime, /"skills\/august-signal\/SKILL\.md"/);
    });
});
