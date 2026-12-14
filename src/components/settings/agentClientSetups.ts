/**
 * Agent access — one setup per client, built from the paths the bridge
 * reports. Pure, so the copy text a trader pastes is checked in a test
 * rather than eyeballed. Every client launches the SAME stdio MCP server
 * (`mcpCommand`); only the registration line differs. A native binary
 * (`crates/august-cli`) runs directly; only the `.cjs` scripts get `node`.
 */
import { clientCommand, isScriptClient, mcpCommand } from '../../services/infrastructure/agentBridgeService';

export type AgentClientId = 'claude' | 'codex' | 'gemini' | 'lmstudio' | 'shell';

export interface AgentClientRow {
    /** Copy key + testid suffix (`agent-access-copy-<key>`). */
    key: string;
    hint: string;
    value: string;
}

export interface AgentClientSetup {
    id: AgentClientId;
    label: string;
    rows: AgentClientRow[];
}

export const AGENT_CLIENT_ORDER: readonly AgentClientId[] = ['claude', 'codex', 'gemini', 'lmstudio', 'shell'];

export const agentClientSetups = (paths: { mcpPath: string | null; cliPath: string | null }): AgentClientSetup[] => {
    if (!paths.mcpPath) return [];
    const command = mcpCommand(paths.mcpPath);
    const setups: Record<AgentClientId, AgentClientSetup> = {
        claude: { id: 'claude', label: 'Claude Code', rows: [
            { key: 'claude', hint: 'Run once in a terminal:', value: `claude mcp add august -- ${command}` },
        ] },
        codex: { id: 'codex', label: 'Codex CLI', rows: [
            { key: 'codex', hint: 'Run once in a terminal:', value: `codex mcp add august -- ${command}` },
        ] },
        gemini: { id: 'gemini', label: 'Gemini CLI', rows: [
            { key: 'gemini', hint: 'Run once in a terminal:', value: `gemini mcp add august ${command}` },
        ] },
        lmstudio: { id: 'lmstudio', label: 'LM Studio', rows: [
            // LM Studio reads Cursor-style mcp.json: { mcpServers: { name: { command, args } } }.
            { key: 'lmstudio', hint: 'Program → Install → Edit mcp.json, so a local model can use the desk:',
                value: JSON.stringify({ mcpServers: { august: isScriptClient(paths.mcpPath)
                    ? { command: 'node', args: [paths.mcpPath] }
                    : { command: paths.mcpPath, args: [] } } }, null, 2) },
        ] },
        shell: { id: 'shell', label: 'Shell CLI', rows: [
            ...(paths.cliPath ? [{ key: 'shell', hint: 'Check the desk from any shell:', value: `${clientCommand(paths.cliPath)} status` }] : []),
            { key: 'mcp', hint: 'Any other MCP client: a stdio server with this command:', value: command },
        ] },
    };
    return AGENT_CLIENT_ORDER.map(id => setups[id]);
};

/** `http://127.0.0.1:8787/…` → `Listening · 127.0.0.1:8787`; null when unreadable. */
export const agentListeningLabel = (url: string | null): string | null => {
    if (!url) return null;
    try {
        const u = new URL(url);
        return u.port ? `Listening · ${u.hostname}:${u.port}` : `Listening · ${u.hostname}`;
    } catch {
        return null;
    }
};
