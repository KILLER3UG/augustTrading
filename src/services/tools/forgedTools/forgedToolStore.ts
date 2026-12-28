/** The stored tools that models proposed, and what the trader decided about each. */

import { slugOf, validateProposal } from './proposalRules';
import { FORGED_PREFIX, type ForgedTool, type ToolForgeProposal } from './types';

const KEY = 'desk_tools_forged_v1';

export const MAX_FORGED_TOOLS = 50;

/** The app listens and shows a message. */
export const FORGED_PROPOSAL_EVENT = 'august:forged-proposal';

// ── Load and save ───────────────────────────────────────────────────────────

/** A damaged tool would break the list of tools that is sent to a model. */
const isForgedTool = (row: unknown): row is ForgedTool => {
    const tool = row as Partial<ForgedTool> | null;
    if (typeof tool?.id !== 'string' || !tool.id.startsWith(FORGED_PREFIX)) return false;
    if (!['candidate', 'confirmed', 'retired'].includes(tool.status as string)) return false;
    const proposal = tool.proposal as Partial<ToolForgeProposal> | undefined;
    if (typeof proposal?.urlTemplate !== 'string' || !proposal.urlTemplate) return false;
    if (typeof proposal.description !== 'string') return false;
    const { parameters, method } = proposal;
    if (parameters !== undefined && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))) return false;
    return method === undefined || method === 'GET' || method === 'POST';
};

export const loadForgedTools = (): ForgedTool[] => {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    try {
        const stored: unknown = JSON.parse(window.localStorage.getItem(KEY) || '[]');
        if (!Array.isArray(stored)) return [];
        const tools = stored.filter(isForgedTool);
        if (tools.length !== stored.length) {
            console.warn(`[toolForge] dropped ${stored.length - tools.length} unreadable forged-tool row(s)`);
        }
        return tools;
    } catch {
        return [];
    }
};

const KEEP_ORDER: Record<ForgedTool['status'], number> = { confirmed: 0, candidate: 1, retired: 2 };

const lastChange = ({ updatedAt, createdAt }: ForgedTool): string =>
    [updatedAt, createdAt].find(time => typeof time === 'string' && time) ?? '';

/** Approved tools stay longest, then proposals, then retired ones. Within a group the newest stay. */
const dropOverLimit = (tools: ForgedTool[]): ForgedTool[] => {
    if (tools.length <= MAX_FORGED_TOOLS) return tools;
    // Turned around first, so that of two tools with the same time the later one stays.
    const kept = new Set([...tools].reverse()
        .sort((a, b) => KEEP_ORDER[a.status] - KEEP_ORDER[b.status] || lastChange(b).localeCompare(lastChange(a)))
        .slice(0, MAX_FORGED_TOOLS));
    const dropped = tools.filter(tool => !kept.has(tool)).map(tool => tool.id);
    console.warn(`[toolForge] dropped ${dropped.length} lowest-priority forged tool(s) over the ${MAX_FORGED_TOOLS}-tool cap: ${dropped.join(', ')}`);
    return tools.filter(tool => kept.has(tool));
};

/** False if nothing was stored. The caller must not tell the trader that it was. */
const save = (tools: ForgedTool[]): boolean => {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    try {
        window.localStorage.setItem(KEY, JSON.stringify(dropOverLimit(tools)));
        return true;
    } catch {
        return false;
    }
};

/** Returns the changed tool, or undefined if it doesn't exist or the change wasn't stored. */
const changeTool = (id: string, change: (tool: ForgedTool) => Partial<ForgedTool>): ForgedTool | undefined => {
    const tools = loadForgedTools();
    const tool = tools.find(candidate => candidate.id === id);
    if (!tool) return undefined;
    Object.assign(tool, change(tool), { updatedAt: new Date().toISOString() });
    return save(tools) ? tool : undefined;
};

// ── A model's proposal ──────────────────────────────────────────────────────

/**
 * Checks and stores a proposal. Throws if it is refused or can't be stored. An approved tool with the same name stays as it
 * is and is returned, so that a model can't replace what the trader approved.
 */
export const proposeForgedTool = (proposal: ToolForgeProposal, proposedBy?: string): ForgedTool => {
    const { ok, errors } = validateProposal(proposal);
    if (!ok) throw new Error(`Invalid tool proposal: ${errors.join('; ')}`);

    const id = `${FORGED_PREFIX}${slugOf(proposal.name)}`;
    const tools = loadForgedTools();
    const existing = tools.find(tool => tool.id === id);
    if (existing?.status === 'confirmed') {
        console.warn(`[toolForge] Re-proposal "${proposal.name}" ignored — a confirmed tool already owns the id "${id}". Retire it first to replace it.`);
        return existing;
    }

    const now = new Date().toISOString();
    const tool: ForgedTool = {
        id, proposal, status: 'candidate', uses: 0, successes: 0, createdAt: now, updatedAt: now, proposedBy,
    };
    if (!save([...tools.filter(other => other.id !== id), tool])) {
        throw new Error('the proposal could not be stored (storage is full or unavailable), so nothing was saved');
    }
    try {
        window.dispatchEvent(new CustomEvent(FORGED_PROPOSAL_EVENT, { detail: { id, name: proposal.name } }));
    } catch {
        // Tests run without a page.
    }
    return tool;
};

// ── The trader's decision ───────────────────────────────────────────────────

/** Only call this for a click of the trader. */
export const approveForgedTool = (id: string): ForgedTool | undefined => changeTool(id, () => ({ status: 'confirmed' }));

export const retireForgedTool = (id: string): ForgedTool | undefined => changeTool(id, () => ({ status: 'retired' }));

/** False if it couldn't be stored: the tool would be back after a restart. */
export const deleteForgedTool = (id: string): boolean => save(loadForgedTools().filter(tool => tool.id !== id));

/** If the count can't be stored, that is no reason to report the call as failed. */
export const countForgedToolUse = (id: string, worked: boolean): void => {
    changeTool(id, ({ uses, successes }) => ({ uses: uses + 1, successes: successes + (worked ? 1 : 0) }));
};
