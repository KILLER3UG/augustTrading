import type { DeskToolHandler, DeskToolHandlers } from './types';
import { chartControlTools } from './handlers/chartControlHandlers';
import { runGetChartStudies, runGetChartView } from './handlers/chartHandlers';
import { conversationTools } from './handlers/conversationHandlers';
import { runGoalTool } from './handlers/goalHandlers';
import { runJournalTool } from './handlers/journalHandlers';
import { marketReadTools } from './handlers/marketReadHandlers';
import { runMemoryWriteTool } from './handlers/memoryWriteHandlers';
import { notebookTools } from './handlers/notebookHandlers';
import { runProfileOrPaperTool } from './handlers/profileHandlers';
import { selfChangeTools } from './handlers/selfChangeHandlers';
import { setupScanTools } from './handlers/setupScanHandlers';
import { signalTools } from './handlers/signalHandlers';
import { runSimulationTool } from './handlers/simulationHandlers';
import { skillTools } from './handlers/skillHandlers';
import { standingWorkTools } from './handlers/standingWorkHandlers';
import { tradeMathTools } from './handlers/tradeMathHandler';
import { tradeRecordTools } from './handlers/tradeRecordHandlers';

/** For a file whose one function runs several tools and picks by `call.name`. */
const oneHandlerFor = (handler: DeskToolHandler, names: string[]): DeskToolHandlers =>
    Object.fromEntries(names.map(name => [name, handler]));

/** Loaded on first use, to keep the startup code small. */
const runDeskSettings: DeskToolHandler = async (call, context) => {
    const { runDeskSettingsTool } = await import('./handlers/deskSettingsHandlers');
    return runDeskSettingsTool(call, context);
};

/** Every desk tool a model can call. The definitions that models see are in `definitions.ts`. */
const TOOL_HANDLERS: DeskToolHandlers = {
    ...conversationTools,
    ...notebookTools,
    ...skillTools,
    ...selfChangeTools,
    ...signalTools,
    ...standingWorkTools,
    ...marketReadTools,
    ...setupScanTools,
    ...tradeMathTools,
    ...tradeRecordTools,
    ...chartControlTools,
    ...oneHandlerFor(runMemoryWriteTool, [
        'remember', 'memory_add', 'memory_read', 'memory_delete', 'read_memory', 'memory_update', 'forget',
        'memory',
    ]),
    ...oneHandlerFor(runGoalTool, [
        'list_goals', 'open_goal', 'create_goal', 'update_goal', 'restore_goal', 'list_self_changes',
        'propose_self_change', 'revert_self_change',
    ]),
    ...oneHandlerFor(runJournalTool, [
        'correct_trade_outcome', 'update_trade', 'close_trade', 'run_review', 'propose_risk_change',
        'propose_ai_setting_change', 'propose_strategy_activation', 'propose_session_plan', 'propose_rule_change',
        'refresh_journal_review',
    ]),
    ...oneHandlerFor(runSimulationTool, [
        'run_monte_carlo', 'get_setup_history_stats',
    ]),
    ...oneHandlerFor(runProfileOrPaperTool, [
        'profile_list', 'profile_create', 'profile_setup', 'profile_use', 'paper_account', 'paper_order',
    ]),
    get_chart_view: async (call, context, fallback) => ({ content: await runGetChartView(call, context, fallback) }),
    get_chart_studies: async (call, context, fallback) => ({ content: await runGetChartStudies(call, context, fallback) }),
    desk_settings_read: runDeskSettings,
    desk_settings_write: runDeskSettings,
};

/** Own names only, so a model that calls `constructor` or `toString` gets "Unknown tool". */
export const findToolHandler = (name: string): DeskToolHandler | undefined =>
    Object.hasOwn(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : undefined;
