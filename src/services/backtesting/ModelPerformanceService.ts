/**
 * How well each AI model did on past trades: its record by situation, its last trades, whether its confidence words fit
 * the results, and the text about all of it for the model that decides. The parts are in ./modelPerformance.
 */

export {
    getCalibrationSummaries, recordProviderConfidenceCalibration, syncConfidenceCalibrationFromTradeLog,
} from './modelPerformance/calibration';
export { creditedWinForAnalyst, getTradeProviders } from './modelPerformance/credit';
export { syncRollingWindowFromTradeLog } from './modelPerformance/recentTrades';
export { syncFromTradeLog, trackTradeOutcome } from './modelPerformance/record';
export {
    initModelPerformanceService, loadPerformanceData, loadRollingWindowData, savePerformanceData,
} from './modelPerformance/store';
export { generateWeightedVotingContext, shrunkWinRate } from './modelPerformance/votingContext';
