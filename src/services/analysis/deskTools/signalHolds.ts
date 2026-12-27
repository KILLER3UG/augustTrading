import { classifyUtcSession } from '../../../utils/utcSession';
import { readAllCases } from '../../learning/caseBook/gradedCases';
import { recallBlock, recallHoldHead, recallHoldPasses } from '../../learning/caseBook/recallHold';
import { similarCases } from '../../learning/caseBook/similarCases';
import { coinOf, normaliseRegime } from '../../learning/caseBook/tradeCase';
import { adoptedRulesFor, deskRuleLine } from '../../learning/deskReview/deskRules';
import type { DeskToolCall, DeskToolResult } from './types';

/**
 * Reasons to hold a signal back before it is sent. Each check returns the text for the model, or null to let the call
 * run. A check that fails lets the call run too: these are reminders, not limits.
 */

/** Held until the model has run the tools that the trader's standing rules ask for before any signal. */
export const beforeCommitHoldFor = async (
    call: DeskToolCall,
    ranThisTurn: ReadonlySet<string>,
): Promise<DeskToolResult | null> => {
    try {
        const { beforeCommitRequirements } = await import('../../trade/triggerService');
        const missing = beforeCommitRequirements().filter(r => !ranThisTurn.has(r.tool));
        if (missing.length === 0) return null;
        const rules = missing.map(r => `before any signal run ${r.tool} ("${r.instruction}", ${r.id})`).join('; ');
        return {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            content: `HELD — ${call.name} was NOT executed. The trader's standing rule${missing.length > 1 ? 's' : ''}: ${rules}. Run ${missing.map(r => r.tool).join(' and ')} now, then call ${call.name} again.`,
        };
    } catch {
        return null;
    }
};

type ChartReader = () => { evalCandles?: { close: number }[] } | null;

/** Fewer closes than this say too little about the trend. */
const MIN_CLOSES_FOR_REGIME = 30;

/** The trend on the chart, or undefined when it can't be told or the chart shows another coin. */
const regimeOnChart = async (
    symbol: string,
    chartSymbol: string | undefined,
    readChart: ChartReader | undefined,
): Promise<ReturnType<typeof normaliseRegime>> => {
    try {
        if (chartSymbol && coinOf(chartSymbol) !== coinOf(symbol)) return undefined;
        const closes = (readChart?.()?.evalCandles ?? []).map(c => c.close);
        if (closes.length < MIN_CLOSES_FOR_REGIME) return undefined;
        return normaliseRegime((await import('../../trade/regime')).trendBias(closes));
    } catch {
        return undefined;
    }
};

/**
 * Held once per coin and direction to show how similar past trades ended, and the trader's own rules for this
 * situation. `shown` remembers what was already shown.
 */
export const recallHoldFor = async (
    call: DeskToolCall,
    defaultSymbol: string | undefined,
    shown: Set<string>,
    getChartSnapshot: ChartReader | undefined,
    viewedSkills: readonly string[],
): Promise<DeskToolResult | null> => {
    try {
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const dir = String(args.direction ?? '').toLowerCase();
        if (dir !== 'long' && dir !== 'short') return null;
        const symbol = String((call.name === 'emit_signal' ? args.coin : args.symbol) || defaultSymbol || '');
        if (!symbol) return null;
        const key = `${coinOf(symbol)}:${dir}`;
        if (shown.has(key)) return null;
        shown.add(key);

        const regime = await regimeOnChart(symbol, defaultSymbol, getChartSnapshot);
        const playbook = [args.skillSlug, args.skill_slug].find((slug): slug is string => typeof slug === 'string')
            ?? viewedSkills[viewedSkills.length - 1];
        const situation = { regime, session: classifyUtcSession(Date.now()), ...(playbook ? { playbook } : {}) };
        const query = { coin: symbol, dir: dir as 'long' | 'short', situation };
        const summary = similarCases(await readAllCases(), query);
        const rules = adoptedRulesFor({ dir: query.dir, situation });
        // The trader's own rule is always worth showing. Past trades only when there are enough and they say something.
        if (rules.length === 0 && !recallHoldPasses(summary)) return null;
        return {
            toolCallId: call.id,
            name: call.name,
            ok: true,
            content: [
                recallHoldHead(call.name),
                summary.n > 0 ? recallBlock(query, summary) : 'No graded case matches this situation closely yet.',
                ...(rules.length > 0 ? [`Your adopted desk rule(s) cover this situation (context, not a veto):\n${rules.map(r => `- ${deskRuleLine(r)}`).join('\n')}`] : []),
                `Weigh it, then call ${call.name} again (as it was, or revised), or call decline_trade if the record says skip. Say in your reply what the record showed.`,
            ].join('\n\n'),
        };
    } catch {
        return null;
    }
};
