import type { DeskToolHandler, DeskToolHandlers } from './types';
import { chartControlTools } from './handlers/chartControlHandlers';
import { runGetChartStudies, runGetChartView } from './handlers/chartHandlers';
import { conversationTools } from './handlers/conversationHandlers';
import { goalTools } from './handlers/goalHandlers';
import { marketReadTools } from './handlers/marketReadHandlers';
import { runMemoryWriteTool } from './handlers/memoryWriteHandlers';
import { notebookTools } from './handlers/notebookHandlers';
import { paperTools } from './handlers/paperHandlers';
import { profileTools } from './handlers/profileHandlers';
import { proposalTools } from './handlers/proposalHandlers';
import { reviewTools } from './handlers/reviewHandlers';
import { selfChangeTools } from './handlers/selfChangeHandlers';
import { selfModTools } from './handlers/selfModHandlers';
import { setupScanTools } from './handlers/setupScanHandlers';
import { signalTools } from './handlers/signalHandlers';
import { simulationTools } from './handlers/simulationHandlers';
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
    ...goalTools,
    ...profileTools,
    ...selfChangeTools,
    ...selfModTools,
    ...signalTools,
    ...standingWorkTools,
    ...marketReadTools,
    ...setupScanTools,
    ...tradeMathTools,
    ...simulationTools,
    ...tradeRecordTools,
    ...paperTools,
    ...proposalTools,
    ...reviewTools,
    ...chartControlTools,
    ...oneHandlerFor(runMemoryWriteTool, [
        'remember', 'memory_add', 'memory_read', 'memory_delete', 'read_memory', 'memory_update', 'forget',
        'memory',
    ]),
    get_chart_view: async (call, context, fallback) => ({ content: await runGetChartView(call, context, fallback) }),
    get_chart_studies: async (call, context, fallback) => ({ content: await runGetChartStudies(call, context, fallback) }),
    desk_settings_read: runDeskSettings,
    desk_settings_write: runDeskSettings,
};

/** Own names only, so a model that calls `constructor` or `toString` gets "Unknown tool". */
export const findToolHandler = (name: string): DeskToolHandler | undefined =>
    Object.hasOwn(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : undefined;
