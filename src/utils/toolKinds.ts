/**
 * What kind of tool each tool is, and the lists of tool names that follow from it. Everything here is read from the rows in
 * `toolRegistry/`, so a new tool gets one row there and is then right everywhere.
 */

import { CHART_AND_APP_TOOLS } from './toolRegistry/chartAndAppTools';
import { DESK_TOOLS } from './toolRegistry/deskTools';
import { MEMORY_TOOLS } from './toolRegistry/memoryTools';
import { READ_TOOLS } from './toolRegistry/readTools';
import { STUDY_TOOLS } from './toolRegistry/studyTools';
import type { ToolKind, ToolRegistryEntry } from './toolRegistry/types';

export type { ToolKind };

/** The lists below keep the order of the rows. */
export const TOOL_REGISTRY: readonly ToolRegistryEntry[] = [
    ...READ_TOOLS, ...STUDY_TOOLS, ...MEMORY_TOOLS, ...DESK_TOOLS, ...CHART_AND_APP_TOOLS,
];

const namesWhere = (keep: (tool: ToolRegistryEntry) => unknown): string[] =>
    TOOL_REGISTRY.filter(keep).map(tool => tool.name);

// ── Kinds and names on screen ───────────────────────────────────────────────

/** The order kinds are listed in. */
export const KIND_ORDER: readonly ToolKind[] = ['read', 'search', 'compute', 'draw', 'write', 'present', 'other'];

/** The word for a kind, for tooltips and screen readers. */
export const toolKindLabel = (kind: ToolKind): string => KIND_ORDER.includes(kind) && kind !== 'other' ? kind : 'step';

export interface ToolKindInfo {
    kind: ToolKind;
    /** What the status line says while the tool works. */
    activity: string;
}

/** By label in lower case, because a saved chat only holds the label. */
const KIND_BY_LABEL: Record<string, ToolKindInfo> = Object.fromEntries(TOOL_REGISTRY.flatMap(
    ({ label, labelAliases = [], kind, activity }) =>
        [label, ...labelAliases].map(name => [name.toLowerCase(), { kind, activity }]),
));

/** An unknown label gives an empty activity, and the caller then shows the label itself. */
export const toolKindOf = (label: string): ToolKindInfo =>
    KIND_BY_LABEL[(label ?? '').trim().toLowerCase()] ?? { kind: 'other', activity: '' };

/** Tool name, or an older name of it, to the name on screen. */
export const TOOL_LABELS: Record<string, string> = Object.fromEntries(TOOL_REGISTRY.flatMap(
    ({ name, aliases = [], label }) => [name, ...aliases].map(key => [key, label]),
));

export const toolLabel = (name: string): string => TOOL_LABELS[name] ?? name.replace(/_/g, ' ');

// ── Lists by what a tool does ───────────────────────────────────────────────

/** The tools the desk's own chat gets. */
export const DESK_TOOL_NAMES: readonly string[] = namesWhere(tool => tool.deskGrant);

export const PAPER_TOOL_NAMES = ['paper_account', 'paper_order'] as const;

export const CACHEABLE_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.cacheable));

export const STAMPED_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.stamped));

/** With the older names, because a model may still call a tool by one. */
export const MEMORY_OFF_TOOLS: ReadonlySet<string> = new Set(
    TOOL_REGISTRY.filter(tool => tool.memoryGated).flatMap(tool => [tool.name, ...(tool.aliases ?? [])]),
);

export const UNTRUSTED_RESULT_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.untrusted));

export const STATEFUL_DESK_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.stateful));

export const ACTIONABLE_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.actionable));

export const ACTIONABLE_TOOL_META: Readonly<Record<string, { verb: string; failNoun?: string }>> = Object.fromEntries(
    TOOL_REGISTRY.flatMap(tool => (tool.actionable ? [[tool.name, tool.actionable]] : [])),
);

export const MARKET_TOOL_NAMES: readonly string[] = namesWhere(tool => tool.marketTool);

const MARKET_READ_TOOLS: ReadonlySet<string> = new Set(namesWhere(tool => tool.marketTool || tool.marketRead));

export const isMarketReadTool = (name: string): boolean => MARKET_READ_TOOLS.has(name);

// ── What a seat may use ─────────────────────────────────────────────────────

export type SeatToolGrant = readonly string[] | 'all';

/** Means "no tools". An empty list would be read as "no limit". */
export const NO_TOOLS_ALLOWED: string[] = [''];

/** The tools of a goal that exist and that the seat has too. */
export const intersectGoalPolicy = (
    seat: SeatToolGrant | undefined,
    policy: readonly string[],
    realToolNames: readonly string[],
): string[] => {
    const seatHas = (name: string) => seat === 'all' || (Array.isArray(seat) && seat.includes(name));
    const keep = policy.filter(name => realToolNames.includes(name) && seatHas(name));
    return keep.length > 0 ? keep : [...NO_TOOLS_ALLOWED];
};

// ── Plan mode ───────────────────────────────────────────────────────────────

/**
 * Everything that writes, trades or sets an alarm. Plan mode only checks an idea, so these are left out of the tools sent
 * to the model, left out of `load_tools`, and refused when called anyway.
 */
export const PLAN_MODE_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
    'paper_order', 'profile_create', 'profile_setup', 'desk_settings_write',
    'emit_signal',
    'watch_price',
    'wake_me',
    'cancel_watch',
    'remember',
    'forget',
    'memory',
    'memory_add',
    'memory_update',
    'memory_delete',
    'write_memory_note',
    'amend_memory',
    'skill_manage',
    'skill_write',
    'propose_self_change',
    'revert_self_change',
    'repo_edit',
    'repo_apply',
    'forge_tool',
    'create_goal',
    'update_goal',
    'restore_goal',
    'propose_strategy',
    'standing_trigger',
    'background_task',
]);

export const isBlockedInPlanMode = (name: string): boolean => PLAN_MODE_BLOCKED_TOOLS.has(name);

export const filterToolsForPlanMode = (names: readonly string[], planMode: boolean): string[] =>
    planMode ? names.filter(name => !PLAN_MODE_BLOCKED_TOOLS.has(name)) : [...names];

/** Added at the end of the prompt, never at its start, or the provider's prompt cache would be lost. */
export const PLAN_MODE_MANDATE =
    '[PLAN MODE — READ-ONLY] Execution, watch-arming, and memory/skill writes are LOCKED for this turn. '
    + 'Verify geometry and costs deterministically with `trade_math`, run `setup_replay` / `divergences` / `scan_confluence` as needed, '
    + 'plot levels on the chart (`mark_trade_levels` / `draw_on_chart` / `draw_tool_levels`), and emit a reviewable Trade Plan Card with `present_trade` (or decline with `decline_trade`). '
    + 'Do NOT attempt `paper_order`, `emit_signal`, `watch_price`, `wake_me`, or memory/skill writes on this /plan turn.';
