import type { DeskToolHandler, DeskToolHandlers } from './types';
import { chartControlTools } from './handlers/chartControlHandlers';
import { runGetChartStudies, runGetChartView } from './handlers/chartHandlers';
import { conversationTools } from './handlers/conversationHandlers';
import { goalTools } from './handlers/goalHandlers';
import { marketReadTools } from './handlers/marketReadHandlers';
import { memoryTools } from './handlers/memoryHandlers';
import { notebookTools } from './handlers/notebookHandlers';
import { paperTools } from './handlers/paperHandlers';
import { paperWatchTools } from './handlers/paperWatchHandler';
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

/** Loaded on first use, to keep the startup code small. */
const runDeskSettings: DeskToolHandler = async (call, context, fallback) => {
    const { deskSettingsTools } = await import('./handlers/deskSettings/tools');
    return deskSettingsTools[call.name](call, context, fallback);
};

/** Every desk tool a model can call. The definitions that models see are in `definitions.ts`. */
const TOOL_HANDLERS: DeskToolHandlers = {
    ...conversationTools,
    ...memoryTools,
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
    ...paperWatchTools,
    ...proposalTools,
    ...reviewTools,
    ...chartControlTools,
    get_chart_view: async (call, context, fallback) => ({ content: await runGetChartView(call, context, fallback) }),
    get_chart_studies: async (call, context, fallback) => ({ content: await runGetChartStudies(call, context, fallback) }),
    desk_settings_read: runDeskSettings,
    desk_settings_write: runDeskSettings,
};

/** Own names only, so a model that calls `constructor` or `toString` gets "Unknown tool". */
export const findToolHandler = (name: string): DeskToolHandler | undefined =>
    Object.hasOwn(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : undefined;
