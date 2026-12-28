/**
 * Tools that a model proposes itself. Such a tool only describes a web request, it never holds code. The app makes the
 * request and sets the limits, and the trader approves the tool first.
 */

export interface ToolForgeProposal {
    name: string;
    description: string;
    /** What the model fills in at each call. */
    parameters: Record<string, 'string' | 'number' | 'boolean'>;
    /** The address with {parameter} slots, e.g. https://api.x.com/v1/{symbol}/depth */
    urlTemplate: string;
    method?: 'GET' | 'POST';
    /** Always the same. Slots and secrets are refused. */
    headers?: Record<string, string>;
    /** Parameters that go into the query: the parameter's name to the name in the address. */
    paramMapping?: Record<string, string>;
    /** The part of the answer to use, e.g. `data.result`. */
    extractPath?: string;
    /** How long an answer may be used again, in ms. */
    ttlMs?: number;
}

export interface ForgedTool {
    /** `custom_` and the name. */
    id: string;
    proposal: ToolForgeProposal;
    /** Only confirmed tools can be used. Only the trader can confirm one. */
    status: 'candidate' | 'confirmed' | 'retired';
    uses: number;
    /** Calls that gave an answer. */
    successes: number;
    createdAt: string;
    updatedAt: string;
    /** The model that proposed it. */
    proposedBy?: string;
}

/** Every tool a model proposed has an id with this in front, which keeps it apart from August's own tools. */
export const FORGED_PREFIX = 'custom_';
