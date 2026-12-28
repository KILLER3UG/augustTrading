/** Limits on one turn that uses tools. Times are in milliseconds. */

/** The most times the model may ask for tools in one turn. It normally stops by itself, so this only ends a turn that doesn't. */
export const MAX_DESK_TOOL_ROUNDS = 8;

/** The most time the tools of one turn may take together. The model's own thinking and writing don't count. */
export const DESK_TURN_BUDGET_MS = 180_000;
/** The share of that time after which the model is told once to finish. */
export const DESK_TURN_WRAPUP_AT = 0.8;

/** The most time one tool call may take. Keep it far below the limit of the turn. */
export const DESK_TOOL_TIMEOUT_MS = 20_000;
/** For reading every coin, which takes about 12 seconds, or more when Binance's limit for this minute is nearly used.
 *  Keep it below the 60 seconds that an outside agent's call may take. `paper_watch` waits for up to 48 seconds. */
const LONG_TOOL_TIMEOUT_MS = 55_000;
const LONG_TOOLS: ReadonlySet<string> = new Set(['run_screener', 'find_best_setups', 'paper_watch']);
export const toolDeadlineMs = (name: string): number =>
    (LONG_TOOLS.has(name) ? LONG_TOOL_TIMEOUT_MS : DESK_TOOL_TIMEOUT_MS);

/** A call that takes longer than this says that it is still working. */
export const SLOW_CALL_NOTICE_MS = 2_000;

/** The most tokens for one answer of the model, tool calls included. Many models count their thinking too, so with less
 *  room they can stop before the tool call is written. */
export const DESK_ROUND_MAX_TOKENS = 8192;
