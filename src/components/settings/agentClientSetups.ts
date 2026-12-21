/**
 * Agent access — one setup per client, built from the paths the bridge
 * reports. Pure, so the copy text a trader pastes is checked in a test
 * rather than eyeballed. Every client launches the SAME stdio MCP server
 * (`mcpCommand`); only the registration line differs. A native binary
 * (`crates/august-cli`) runs directly; only the `.cjs` scripts get `node`.
 */
import { clientCommand, isScriptClient, mcpCommand } from '../../services/infrastructure/agentBridgeService';

export type AgentClientId = 'claude' | 'claude_desktop' | 'antigravity' | 'codex' | 'cursor' | 'gemini' | 'lmstudio' | 'shell';

interface AgentClientRow {
    /** Copy key + testid suffix (`agent-access-copy-<key>`). */
    key: string;
    hint: string;
    value: string;
}

interface AgentClientSetup {
    id: AgentClientId;
    label: string;
    rows: AgentClientRow[];
}

export const AGENT_CLIENT_ORDER: readonly AgentClientId[] = ['claude', 'claude_desktop', 'antigravity', 'codex', 'cursor', 'gemini', 'lmstudio', 'shell'];

/** The `{ command, args }` entry a JSON-configured client (Antigravity, LM
 *  Studio) runs: the same server `mcpCommand` names, unquoted, split. */
const mcpServerEntry = (mcpPath: string): { command: string; args: string[] } => (isScriptClient(mcpPath)
    ? { command: 'node', args: [mcpPath] }
    : { command: mcpPath, args: [] });

/** The signal skill the client installs beside the MCP server
 *  (`agentClient/skills/august-signal/SKILL.md`), in the path's own separator. */
export const signalSkillPath = (mcpPath: string): string => {
    const cut = Math.max(mcpPath.lastIndexOf('/'), mcpPath.lastIndexOf('\\'));
    const sep = mcpPath.includes('\\') ? '\\' : '/';
    const dir = cut >= 0 ? mcpPath.slice(0, cut) : '.';
    return [dir, 'skills', 'august-signal', 'SKILL.md'].join(sep);
};

export const agentClientSetups = (paths: { mcpPath: string | null; cliPath: string | null }): AgentClientSetup[] => {
    if (!paths.mcpPath) return [];
    const command = mcpCommand(paths.mcpPath);
    const skill = signalSkillPath(paths.mcpPath);
    const skillDir = skill.slice(0, -'SKILL.md'.length - 1);
    const setups: Record<AgentClientId, AgentClientSetup> = {
        claude: { id: 'claude', label: 'Claude Code', rows: [
            { key: 'claude', hint: 'Run once in a terminal (or click Connect above):', value: `claude mcp add august -- ${command}` },
            { key: 'claude-skill', hint: 'For August\'s signal method, copy this folder into ~/.claude/skills/:', value: skillDir },
        ] },
        claude_desktop: { id: 'claude_desktop', label: 'Claude Desktop', rows: [
            { key: 'claude_desktop', hint: 'Add to claude_desktop_config.json (or click Connect above):',
                value: JSON.stringify({ mcpServers: { august: mcpServerEntry(paths.mcpPath) } }, null, 2) },
        ] },
        codex: { id: 'codex', label: 'Codex CLI', rows: [
            { key: 'codex', hint: 'Run once in a terminal (or click Connect above):', value: `codex mcp add august -- ${command}` },
            { key: 'codex-skill', hint: 'For August\'s signal method, add this file\'s Steps to your AGENTS.md:', value: skill },
        ] },
        cursor: { id: 'cursor', label: 'Cursor', rows: [
            { key: 'cursor', hint: 'Add to ~/.cursor/mcp.json (or click Connect above):',
                value: JSON.stringify({ mcpServers: { august: mcpServerEntry(paths.mcpPath) } }, null, 2) },
        ] },
        gemini: { id: 'gemini', label: 'Gemini CLI', rows: [
            { key: 'gemini', hint: 'Run once in a terminal (or click Connect above):', value: `gemini mcp add august ${command}` },
        ] },
        antigravity: { id: 'antigravity', label: 'Antigravity', rows: [
            // Agent panel → … → MCP Servers → Manage MCP Servers → View raw config.
            { key: 'antigravity', hint: 'MCP Servers → Manage MCP Servers → View raw config (or click Connect above):',
                value: JSON.stringify({ mcpServers: { august: mcpServerEntry(paths.mcpPath) } }, null, 2) },
            { key: 'antigravity-skill', hint: 'For August\'s signal method, copy this folder into ~/.gemini/config/skills/:', value: skillDir },
        ] },
        lmstudio: { id: 'lmstudio', label: 'LM Studio', rows: [
            // LM Studio reads Cursor-style mcp.json: { mcpServers: { name: { command, args } } }.
            { key: 'lmstudio', hint: 'Program → Install → Edit mcp.json (or click Connect above):',
                value: JSON.stringify({ mcpServers: { august: mcpServerEntry(paths.mcpPath) } }, null, 2) },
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
