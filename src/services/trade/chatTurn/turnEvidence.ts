/** The measured facts and recalled lessons a dock message carries beside the chart. */

import { collectLiveMarketContextForSymbol } from '../scopedRulesRuntime';
import { evaluateScopedRules, formatLiveTapeHeader, type LiveTapeDrawingDistance } from '../scopedRules';
import { listSkillFiles } from '../../learning/skills/skillFiles';
import { cachedSkillStatusRows } from '../../learning/skills/skillStatus';
import { routeSkillsForContext } from '../../learning/skills/skillRouting';
import { selectFailureEpisodes } from '../../learning/turnRecall/recallFailures';
import { selectPreTurnMemories } from '../../learning/turnRecall/recallMemories';
import { listDeclines } from '../declineLog';
import { readSignals } from '../../signals/signalLedger';
import { classifyUtcSession } from '../../../utils/utcSession';
import { autopsyRowsFromSignals } from '../../learning/executionAutopsy/autopsyRows';
import { getCachedCuratedMemorySnapshot } from '../../learning/curatedMemory/promptSnapshot';
import { listProfileMemories } from '../../learning/facts/readFacts';
import { skillFormatIssues } from '../../../utils/skillFrontmatter';
import type { ChatTurnRunnerDeps } from './runnerDeps';

interface TurnEvidenceInput extends Pick<ChatTurnRunnerDeps, 'symbol' | 'interval' | 'allDrawings' | 'getChartSnapshot' | 'memoryEnabled'> {
    /** A skill the trader opened by name is sent in full, so it is left out of the routed ones. */
    invokedSkillSlug?: string;
}

/** The live tape, and the rules, skills and memories that fit this moment. '' when there are none. */
export const buildTurnEvidence = (input: TurnEvidenceInput): { liveTape: string; evidence: string } => {
    const { symbol, interval, allDrawings, getChartSnapshot, memoryEnabled, invokedSkillSlug } = input;
    const skillStatuses = cachedSkillStatusRows();
    const snapForRules = getChartSnapshot?.() ?? null;
    const liveCtx = collectLiveMarketContextForSymbol(symbol, {
        evalCandles: snapForRules?.evalCandles ?? snapForRules?.candles ?? null,
        interval,
        markPrice: snapForRules?.markPrice ?? null,
    });
    const liveTapeDrawings: LiveTapeDrawingDistance[] = [];
    for (let idx = 0; idx < (allDrawings ?? []).length; idx += 1) {
        const d = allDrawings[idx];
        const anchorPrice = typeof d?.points?.[0]?.p === 'number' && Number.isFinite(d.points[0].p)
            ? d.points[0].p
            : null;
        if (anchorPrice !== null) {
            const isAgentShape = d.origin === 'agent';
            const shortId = isAgentShape
                ? (d.label?.trim() || 'AI level')
                : (d.shortId?.trim() || `#D${idx + 1}`);
            const label = isAgentShape ? undefined : d.label;
            liveTapeDrawings.push({ shortId, ...(label ? { label } : {}), price: anchorPrice });
        }
    }
    const liveTapeTail = formatLiveTapeHeader({
        symbol: liveCtx.symbol,
        interval,
        markPrice: liveCtx.markPrice ?? snapForRules?.markPrice ?? null,
        session: liveCtx.session,
        regime: liveCtx.regime,
        regimesByTf: liveCtx.regimesByTf,
        fundingRate: liveCtx.fundingRate,
        paperHeat: liveCtx.paperHeat,
        equityBasis: liveCtx.equityBasis,
        drawings: liveTapeDrawings,
    });
    const scopedTail = evaluateScopedRules({
        regime: liveCtx.regime,
        fundingRate: liveCtx.fundingRate,
        dailyDrawdownPct: liveCtx.dailyDrawdownPct,
        killSwitchActive: liveCtx.killSwitchActive,
        maxDailyDrawdownPct: liveCtx.maxDailyDrawdownPct,
    }).promptTailBlock;
    const skillRoutingTail = routeSkillsForContext(
        listSkillFiles()
            .filter(sk => sk.slug !== invokedSkillSlug)
            .map(sk => ({
                slug: sk.slug,
                name: sk.name,
                description: sk.description,
                content: sk.file.content,
                status: skillStatuses[sk.slug]?.status,
                formatIssues: skillFormatIssues(sk.file.content).map(i => i.what),
            })),
        {
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            nowMs: liveCtx.nowMs,
            regime: liveCtx.regime,
            fundingRate: liveCtx.fundingRate,
            dailyDrawdownPct: liveCtx.dailyDrawdownPct,
            killSwitchActive: liveCtx.killSwitchActive,
        },
    ).promptTailBlock;
    const memoryRecallTail = memoryEnabled !== false
        ? selectPreTurnMemories({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            memoryMd: getCachedCuratedMemorySnapshot().memoryMd,
            profileEntries: listProfileMemories(),
            maxItems: 3,
        }).promptTailBlock
        : '';
    const failureRecallTail = memoryEnabled !== false
        ? selectFailureEpisodes({
            symbol: liveCtx.symbol,
            session: liveCtx.session,
            regime: liveCtx.regime,
            declines: listDeclines(),
            immediateStopOuts: autopsyRowsFromSignals(readSignals()).map(r => ({
                id: r.id,
                symbol: r.symbol,
                direction: r.direction,
                outcomeR: r.outcomeR,
                mfeR: r.mfeR,
                regime: r.regime,
                session: classifyUtcSession(r.openedAtMs),
                closedAtMs: r.closedAtMs,
                playbook: r.playbook,
            })),
            maxItems: 2,
        }).promptTailBlock
        : '';
    return {
        liveTape: liveTapeTail,
        evidence: [scopedTail, skillRoutingTail, memoryRecallTail, failureRecallTail].filter(Boolean).join('\n\n'),
    };
};
