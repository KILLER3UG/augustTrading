/** Everything the model is told about a closed trade. What was not measured is named as missing, so it is not made up. */
import type { LoggedTrade } from '../../../types/trade';
import { clipNote } from '../../../utils/harnessMarks';

const PLAN_TEXT_CAP = 600;

const measured = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const levelLine = (trade: LoggedTrade): string => {
    const a = trade.analysis;
    const entry = a?.entryPoints?.[0]?.price ?? '—';
    const stop = a?.stopLoss ?? '—';
    const targets = (a?.takeProfit ?? []).map(t => t.price).filter(Boolean).join(' / ') || '—';
    return `entry ${entry} · stop ${stop} · targets ${targets}`;
};

/** Names who measured it, because a number from the autopilot and one from a later check are not the same evidence. */
const riskLine = (trade: LoggedTrade): string => {
    const parts: string[] = [];
    if (measured(trade.realizedR)) parts.push(`${trade.realizedR}R gross (price-measured${trade.rSource ? `, by the ${trade.rSource}` : ''})`);
    if (measured(trade.costR)) parts.push(`${trade.costR}R round-trip cost${trade.slippageModeled === false ? ' — slippage is NOT modelled' : ''}`);
    if (measured(trade.netR)) parts.push(`${trade.netR}R net after cost`);
    if (measured(trade.rMultiple)) parts.push(`${trade.rMultiple}R leveraged percent`);
    if (parts.length) return parts.join(' · ');
    return `no R could be measured${trade.costUnknown ? ` — the ${trade.costUnknown} is unknown` : ''}`;
};

const benchmarkLine = (trade: LoggedTrade): string => {
    const b = trade.benchmark;
    if (!b) return 'benchmark alpha: never measured';
    if (b.unavailableReason || !Number.isFinite(b.alphaPct)) return `benchmark alpha: unavailable (${b.unavailableReason ?? 'no comparison'})`;
    return `vs ${b.benchmarkSymbol} buy-and-hold ${b.benchmarkPct.toFixed(2)}% · trade ${b.tradePct.toFixed(2)}% · alpha ${b.alphaPct.toFixed(2)}%`;
};

const excursionLine = (trade: LoggedTrade): string => {
    if (!measured(trade.maxAdverseExcursion) && !measured(trade.maxFavorableExcursion)) {
        return 'excursion: not measured over the live window';
    }
    const mae = measured(trade.maxAdverseExcursion) ? `${trade.maxAdverseExcursion}%` : '—';
    const mfe = measured(trade.maxFavorableExcursion) ? `${trade.maxFavorableExcursion}%` : '—';
    return `max adverse ${mae} · max favorable ${mfe}${trade.excursionSource ? ` (measured by the ${trade.excursionSource})` : ''}`;
};

/** What the check before the trade said about the plan. */
const gateLine = (trade: LoggedTrade): string => {
    const g = trade.analysis?.gate;
    if (!g) return 'pre-trade gate: never ran — this row was logged UNCAPPED';
    const parts = [`gate ${g.status} at a ${Math.round(g.confidenceCap * 100)}% cap`];
    if (g.refusal) parts.push(`REFUSED: ${g.refusal}`);
    if (g.warnings?.length) parts.push(`cautions: ${g.warnings.join(' | ')}`);
    return parts.join(' · ');
};

const planText = (raw: string | undefined): string => {
    const plan = (raw ?? '').trim();
    if (!plan) return 'no plan text was stored';
    if (plan.length <= PLAN_TEXT_CAP) return plan;
    return `${plan.slice(0, PLAN_TEXT_CAP)}\n${clipNote({ source: 'the plan text', kept: PLAN_TEXT_CAP, total: plan.length })}`;
};

/** `injectedSkills` are the skills the model had read when it made the plan. */
export const reflectionPacket = (trade: LoggedTrade, injectedSkills?: string[]): string => {
    const a = trade.analysis;
    return [
        `SYMBOL: ${a?.coinName ?? '?'}`,
        `DIRECTION: ${a?.direction ?? '?'}${trade.leverage ? ` · leverage ${trade.leverage}x` : ''}`,
        `OUTCOME: ${trade.outcome} · resolved by ${trade.resolutionSource ?? 'unknown writer'}${trade.extendedSLZoneBreach ? ' · the 150% extended-stop zone was breached' : ''}`,
        `LEVELS: ${levelLine(trade)}`,
        `R: ${riskLine(trade)}`,
        `EXCURSION: ${excursionLine(trade)}`,
        `BENCHMARK: ${benchmarkLine(trade)}`,
        `REGIME: ${trade.marketRegime ? `${trade.marketRegime} (${trade.marketRegimeSource ?? 'source unstated'})` : 'never observed — do not assume ranging'}`,
        `GATE: ${gateLine(trade)}`,
        `FAMILY: ${a?.detectedPatternFamily ?? 'none recorded'}`,
        `PLAN FOLLOWED: ${trade.followedPlan === undefined ? 'not recorded' : trade.followedPlan ? 'yes' : `no — ${trade.planDeviationNote ?? 'no note given'}`}`,
        `SKILLS INJECTED ON THAT TURN: ${injectedSkills && injectedSkills.length ? injectedSkills.join(', ') : 'none were listed'}`,
        '',
        'THE PLAN AS IT WAS WRITTEN:',
        planText(a?.strategy),
    ].join('\n');
};
