/**
 * The desk tools: what a model can call to read the market, the chart, the journal and the notebook, and to propose trades.
 * This file is the entrance for the rest of August. The code is in `deskTools/`.
 */
export { DATA_UNAVAILABLE_PREFIX, isDataUnavailable } from '../../utils/harnessMarks';
export { deskToolsMandateFor, DESK_TOOLS_PROMPT, TEXT_TOOL_FALLBACK_PROMPT } from './deskTools/toolPrompts';
export { resolveDefaultSymbol } from './marketData/symbolFromText';
export { isMarketReadTool } from '../../utils/toolKinds';
export { CHART_ACTION_TOOL_DEFS } from './deskTools/toolSchemas/chartToolSchemas';
export { toolActionFromResult, digestToolResult, TOOL_LABELS, toolLabel } from './deskTools/digest';
export type { DeskToolDefinition, DeskToolCall, DeskToolResult, ToolPayload, ToolCallOutcome, DeskToolContext, DeskToolLoopResult, StreamWithDeskToolsOptions } from './deskTools/types';
export { MAX_DESK_TOOL_ROUNDS, DESK_TURN_BUDGET_MS, DESK_TURN_WRAPUP_AT, DESK_TOOL_TIMEOUT_MS, DESK_ROUND_MAX_TOKENS } from './deskTools/turnBudget';
export { withinToolDeadline } from './deskTools/toolDeadline';
export { detectStalledLoop, detectConsecutiveToolFailures } from './deskTools/stallDetection';
export { TOOL_CACHE_TTL_MS, READ_PAGE_CHARS, klineBackedCacheTtlMs, isRepeatGatedTool, clearDeskToolCache } from './deskTools/toolCache';
export { MAX_TOOL_CONTENT_CHARS } from './deskTools/toolBudgets';
export { spillReceiptAllowed, seatIsRestricted, seatAllows, seatAllowsMcp } from './deskTools/seatGrant';
export { budgetToolContent } from './deskTools/budgetToolContent';
export { beforeCommitHoldFor, recallHoldFor } from './deskTools/signalHolds';
export { RECALL_HOLD_MIN_CASES } from '../learning/caseBook/recallHold';
export { fencedToolResult, formatToolResultsForModel } from './deskTools/toolResults';
export { DESK_TOOL_DEFINITIONS, SILENT_LEGACY_TOOL_ALIASES, INITIAL_CHART_ACTION_NAMES, INITIAL_DESK_TOOL_NAMES, COMPACT_LOCAL_INITIAL_DESK_TOOL_NAMES, COMPACT_LOCAL_INITIAL_CHART_ACTION_NAMES, COMPACT_LOCAL_TURN1_MCP_TOOL_SLUGS, QUANT_ENGINE_MCP_TOOL_SLUGS, isQuantEngineMcpTool, withQuantEngineSetting, initialDeskToolNamesFor, initialChartActionNamesFor, turnOneMcpToolNamesFor, LOAD_TOOLS_DEFINITION, loadableDeskToolNamesFor, buildDeskToolCatalogue, toAnthropicTools } from './deskTools/definitions';
export { safeResultUrl } from './deskTools/handlers/webSearch';
export { PRICE_SNAPSHOT_INTERVALS, type PriceSnapshotInterval, normalizePriceSnapshotInterval } from './deskTools/handlers/marketLookups';
export { runAllTimeframes } from './deskTools/handlers/allTimeframes';
export { skillReviewFromTranscript } from './deskTools/handlers/memorySkillHandlers';
export { executeDeskTool, executeDeskTools } from './deskTools/executor';
export { withDeskToolsSystemPrompt } from './deskTools/deskToolsSystemPrompt';
export { parseOpenAIToolCalls, parseTextToolCalls, stripTextToolCalls, malformedToolCallReason, looksTruncatedToolCall } from './deskTools/parsers';
export { runDeskToolLoop } from './deskTools/toolLoop/runDeskToolLoop';
export { streamChatWithDeskTools } from './deskTools/streamChatWithDeskTools';
