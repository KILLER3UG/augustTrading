import { proposeForgedTool } from '../../../tools/forgedTools/forgedToolStore';
import { rejectedResult } from '../toolResults';
import { asString } from '../internal';
import type { DeskToolHandlers } from '../types';

/** Tools that change August itself: its own source checkout and tools that a model proposes. */
export const selfChangeTools: DeskToolHandlers = {
    async repo_read(call) {
        const api = window.electronAPI?.repo;
        if (!api) return rejectedResult(call, 'repo_read is a desktop dev tool — this surface has no repo bridge');
        const info = await api.info();
        if (!info.ok || !info.available) {
            return rejectedResult(call, `repo_read unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
        }
        const target = asString(call.arguments.path);
        const res = target ? await api.read(target) : await api.list('');
        return { content: JSON.stringify(res) };
    },

    async repo_edit(call) {
        const api = window.electronAPI?.repo;
        if (!api) return rejectedResult(call, 'repo_edit is a desktop dev tool — this surface has no repo bridge');
        // The trader's own switch for August changing itself. Having a source checkout is not permission.
        {
            const { getSelfModMode } = await import('../../../selfMod/SelfModificationService');
            if (getSelfModMode() === 'off') {
                return rejectedResult(call, 'repo_edit refused: self-modification is OFF. The trader turns it on in Settings → Usage (config or shadow) before any run may edit this checkout.');
            }
        }
        const info = await api.info();
        if (!info.ok || !info.available) {
            return rejectedResult(call, `repo_edit unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
        }
        const rel = asString(call.arguments.path);
        const text = typeof call.arguments.content === 'string' ? call.arguments.content : '';
        if (!rel) return rejectedResult(call, 'repo_edit needs a repo-relative path');
        if (text.trim().length === 0) {
            return rejectedResult(call, 'repo_edit needs the full new file content — read the file first; empty content is refused');
        }
        const res = await api.write(rel, text);
        const content = JSON.stringify(res.ok
            ? { ...res, note: 'Saved; the dev server applies it on save. Call repo_apply and do not report success until typecheck passes.' }
            : res);
        return { content };
    },

    async repo_apply(call) {
        const api = window.electronAPI?.repo;
        if (!api) return rejectedResult(call, 'repo_apply is a desktop dev tool — this surface has no repo bridge');
        {
            const { getSelfModMode } = await import('../../../selfMod/SelfModificationService');
            if (getSelfModMode() === 'off') {
                return rejectedResult(call, 'repo_apply refused: self-modification is OFF, and applying is the half that runs the build.');
            }
        }
        const info = await api.info();
        if (!info.ok || !info.available) {
            return rejectedResult(call, `repo_apply unavailable: ${info.ok ? (info.reason ?? 'disabled') : info.error}`);
        }
        return { content: JSON.stringify(await api.apply()) };
    },

    async repo_setup(call) {
        const api = window.electronAPI?.repo;
        if (!api) return rejectedResult(call, 'repo_setup is an installed-app tool — this surface has no repo bridge');
        return { content: JSON.stringify(await api.setup()) };
    },

    async forge_tool(call) {
        // Only stores the proposal. It can't run, or reach the network, until a person approves it.
        try {
            const parsed = JSON.parse(String(call.arguments.parameters_json ?? '{}')) as Record<string, string>;
            const tool = proposeForgedTool({
                name: String(call.arguments.name ?? ''),
                description: String(call.arguments.description ?? ''),
                urlTemplate: String(call.arguments.urlTemplate ?? ''),
                parameters: Object.fromEntries(
                    Object.entries(parsed).map(([k, v]) => [k, (v === 'number' || v === 'boolean') ? v : 'string']),
                ),
                extractPath: call.arguments.extractPath ? String(call.arguments.extractPath) : undefined,
            }, 'model:desk');
            return { content: JSON.stringify({ proposed: true, id: tool.id, status: tool.status, note: 'Candidate stored. A human must approve it in Skills → Forged tools before it can run.' }) };
        } catch (err) {
            return rejectedResult(call, `forge_tool rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },
};
