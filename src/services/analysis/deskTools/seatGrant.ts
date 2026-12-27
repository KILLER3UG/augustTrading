import type { SeatToolGrant } from '../../../utils/toolKinds';

/**
 * What a seat may call. A grant is 'all', a list of names, or nothing. An empty list and a missing grant both allow no
 * tool, so a caller that forgets the grant can't hand out the write tools. Every check of a grant goes through here.
 */

/** Whether the grant is a list of names, the only kind that can be widened. */
export const seatIsRestricted = (grant: SeatToolGrant | undefined): grant is readonly string[] =>
    Array.isArray(grant);

export const seatAllows = (grant: SeatToolGrant | undefined, name: string): boolean => {
    if (grant === 'all') return true;
    if (!Array.isArray(grant)) return false;
    if (grant.includes(name)) return true;
    // Older names of `skill_view`.
    return (name === 'skill_reader' || name === 'read_skill') && grant.includes('skill_view');
};

/** The trader sets up MCP tools, so a seat with a list never gets them, not even by name. */
export const seatAllowsMcp = (grant: SeatToolGrant | undefined): boolean =>
    grant === undefined || grant === 'all';

/** Whether a shortened result may offer the rest. Only a seat that can call `read_tool_output` could take up the offer. */
export const spillReceiptAllowed = (allowedTools?: SeatToolGrant): boolean =>
    seatAllows(allowedTools, 'read_tool_output');
