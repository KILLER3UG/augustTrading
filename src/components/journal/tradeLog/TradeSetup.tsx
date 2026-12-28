import React from 'react';
import type { LoggedTrade } from '../../../types';
import { askDesk } from '../../../utils/askDesk';
import { defaultLeverage } from '../../../utils/conversationUtils';
import { toneClass, TONE } from '../../../utils/runStatus';
import SetupLifecycleCard from '../../analysis/SetupLifecycleCard';
import { ChevronDownIcon } from '../../shared/Icons';
import { HeldThrough } from './HeldThrough';
import { MemoryCheckNote } from './MemoryCheckNote';

interface TradeSetupProps {
    trade: LoggedTrade;
    modelIdToName: Record<string, string>;
}

/** The models that made the analysis. Older trades keep one field per provider, and the oldest name no model at all. */
const analystNames = (trade: LoggedTrade, modelIdToName: Record<string, string>): string => {
    const used = Object.values(trade.modelsUsed ?? {});
    const models = used.length > 0 ? used : [
        trade.geminiModelUsed, trade.deepseekModelUsed, trade.zhipuModelUsed, trade.groqModelUsed,
        trade.groqNewModelUsed, trade.groqAlt2ModelUsed, trade.openrouterModelUsed,
    ].filter((m): m is string => Boolean(m));
    return models.length > 0 ? models.map(m => modelIdToName[m] ?? m).join(' + ') : 'Ensemble (legacy)';
};

/** The plan as it was logged, only to read: entry, stop, targets, who made it, and what was corrected. */
export const TradeSetup: React.FC<TradeSetupProps> = ({ trade, modelIdToName }) => {
    const { analysis, outcome, correctedEntry, moderatorModel, leverage } = trade;
    const { stopLoss, stopLossPercentage, entryPoints, takeProfit, coinName, invalidationCriteria } = analysis;
    return (
        <details className="mt-10 group">
            <summary className="cursor-pointer text-ui-base text-zinc-400 hover:text-zinc-200 list-none flex items-center gap-2">
                <ChevronDownIcon className="w-4 h-4 transition-transform group-open:rotate-180" aria-hidden="true" />
                Trade setup
            </summary>
            <div className="mt-6 rounded-bubble overflow-hidden bg-surface-panel/50 border border-hairline">
            <div className="px-5 py-6 space-y-5">
                <SetupLifecycleCard analysis={analysis} outcome={outcome} triggeredEntryIndices={trade.triggeredEntryIndices} compact embedded />
                <div className="grid grid-cols-2 gap-4 text-ui-base pt-2 font-figure tabular-nums">

                    {/* To correct a value, the button asks the desk, which shows a card. */}
                    <div className="col-span-2 flex items-center justify-between bg-surface-page p-3.5 rounded-control border border-hairline mb-1 flex-wrap gap-3">
                        <span className="text-ui-dense font-semibold text-zinc-500">Trade Parameters</span>
                        <div className="flex items-center gap-2.5 flex-wrap">
                            <span className="text-ui-sm text-zinc-400">Leverage:</span>
                            <span className="font-figure font-bold text-zinc-200">{leverage || defaultLeverage()}x</span>
                            <span className="text-ui-sm text-zinc-400">Class:</span>
                            <span className="text-ui-sm text-zinc-300">{(trade.tradeType || analysis?.tradeType || 'auto') === 'scalp' ? '◆ scalp' : '◇ swing'}</span>
                        </div>
                        <button
                            type="button"
                            data-testid="trade-correct-in-chat"
                            onClick={() => askDesk('correct', { tradeId: trade.id, symbol: coinName, at: trade.timestamp })}
                            title="Ask the desk to propose the settlement correction (or the void) through its card"
                            className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                        >
                            Correct in chat
                        </button>
                    </div>

                    <div className="p-4 bg-surface-page rounded-bubble border border-hairline">
                        <span className="text-ui-dense font-semibold text-zinc-500 block mb-1.5">Entry Zone</span>
                        <span className="text-zinc-300 font-bold text-ui-base">{(entryPoints || [])[0]?.price || 'N/A'}</span>
                    </div>
                    <div className="p-4 bg-surface-page rounded-bubble border border-hairline">
                        <span className="text-ui-dense font-semibold text-zinc-500 block mb-1.5">Stop Loss</span>
                        <div className="flex items-baseline gap-2">
                            <span className={`${toneClass('negative', 'softText')} font-bold text-ui-base`}>{stopLoss}</span>
                            {stopLossPercentage && <span className={`${TONE.negative.mutedText} text-ui-2xs`}>{stopLossPercentage}</span>}
                        </div>
                    </div>
                    <div className="col-span-2 p-4 bg-surface-page rounded-bubble border border-hairline">
                        <span className="text-ui-dense font-semibold text-zinc-500 block mb-2">Take Profit Targets</span>
                        <div className="flex flex-wrap gap-2">
                            {(takeProfit || []).map((tp, i) => (
                                <div key={i} className={`flex items-center gap-1 ${TONE.positive.faintSurface} px-2 py-1 rounded-control border ${TONE.positive.softBorder}`}>
                                    <span className={`${toneClass('positive', 'softText')} font-bold`}>{tp.price}</span>
                                    {tp.percentage && <span className={`${TONE.positive.mutedText} text-ui-2xs`}>{tp.percentage}</span>}
                                </div>
                            ))}
                        </div>
                    </div>

                    <HeldThrough trade={trade} />

                    {invalidationCriteria && invalidationCriteria.length > 0 && (
                        <div className={`col-span-2 p-2.5 ${TONE.negative.faintSurface} rounded-control border ${TONE.negative.softBorder} ${TONE.negative.hoverBorder} transition-colors`}>
                            <span className={`text-ui-2xs font-bold ${TONE.negative.mutedText} block mb-1`}>Invalidation Contract</span>
                            <div className="space-y-1">
                                {invalidationCriteria.map((c, i) => (
                                    <div key={i} className={`text-ui-xs ${TONE.negative.ink} leading-snug`}>
                                        <span className={`font-figure font-bold ${toneClass('negative', 'softText')}`}>{c.level}</span>
                                        <span className={`${TONE.negative.ink}`}> — {c.condition}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {correctedEntry && <div className="col-span-2 bg-zinc-500/10 p-2 rounded-control border border-zinc-500/20 text-zinc-300 font-medium">Corrected Entry: {correctedEntry}</div>}

                    <div className="col-span-2 text-ui-2xs text-zinc-600 pt-3 mt-1 border-t border-hairline flex justify-between first-letter:uppercase">
                        <span>Analyst: {analystNames(trade, modelIdToName)}</span>
                        {moderatorModel && <span>Mod (legacy): {modelIdToName[moderatorModel] || 'AI'}</span>}
                    </div>

                    {trade.patternMemoryGate && trade.patternMemoryGate.gateResult !== 'PASS' && (
                        <MemoryCheckNote check={trade.patternMemoryGate} />
                    )}
                </div>
            </div>
            </div>
        </details>
    );
};
