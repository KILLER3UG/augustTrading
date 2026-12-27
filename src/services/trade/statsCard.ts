/**
 * Shows the results of the three tools for statistics (`get_setup_history_stats`, `playbook_attribution`,
 * `get_trade_log`) as a card with their own numbers, so that the model doesn't have to repeat them. After a reload the
 * card is gone.
 */

/** Which receipt this snapshot renders. */
export type StatsTool = 'get_setup_history_stats' | 'playbook_attribution' | 'get_trade_log' | 'risk_state';

const STATS_TOOLS: readonly StatsTool[] = ['get_setup_history_stats', 'playbook_attribution', 'get_trade_log', 'risk_state'];

export interface StatsCardSnapshot {
    tool: StatsTool;
    /** What follows the line `### TOOL RESULT`, unchanged. */
    payload: Record<string, unknown>;
}

export type StatsCardCheck =
    | { ok: true; snapshot: StatsCardSnapshot }
    | { ok: false; refused: string };

/** The card for a tool's result. It must use the tool's numbers and never compute its own. */
export const statsCardFromReceipt = (tool: string, content: string): StatsCardCheck => {
    if (!(STATS_TOOLS as readonly string[]).includes(tool)) {
        return { ok: false, refused: 'not a stats tool' };
    }
    // The result stands between the line `### TOOL RESULT: <tool> (ok)` and the END mark.
    const marker = content.indexOf('### TOOL RESULT:');
    const endFence = content.indexOf('<<<AUGUST-UNTRUSTED END');
    const inner = marker >= 0
        ? content.slice(marker, endFence > marker ? endFence : undefined).split('\n').slice(1).join('\n')
        : content;
    let payload: Record<string, unknown>;
    try {
        payload = JSON.parse(inner) as Record<string, unknown>;
    } catch {
        return { ok: false, refused: 'stats receipt was not JSON — the card renders tool output, never prose' };
    }
    if (tool === 'get_setup_history_stats' && typeof payload.winRate !== 'number' && typeof payload.sample !== 'number') {
        return { ok: false, refused: 'stats receipt missing winRate and sample' };
    }
    return { ok: true, snapshot: { tool: tool as StatsTool, payload } };
};
