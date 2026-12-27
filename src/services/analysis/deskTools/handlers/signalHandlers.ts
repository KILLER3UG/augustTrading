import { getActiveUsername } from '../../../../utils/activeUser';
import { plannedRiskReward } from '../../../../utils/riskReward';
import { classifyUtcSession } from '../../../../utils/utcSession';
import type { DiagnosisBrief } from '../../../tracking/diagnosisBrief';
import { readDiagnoses, readTrackedPositions } from '../../../tracking/positionStore';
import { sameSymbol } from '../../../trade/symbolMark';
import { fetchKlines } from '../../KlineService';
import { fetchMarkIndex } from '../../MarketDataService';
import { rejectedResult } from '../toolResults';
import { asString, asSymbol, liveFormingCandleOf, liveMarkForSymbolOf } from '../internal';
import type { DeskToolHandlers } from '../types';
import { resolveExistingTargetProfile } from './profileHandlers';

/** The signal ledger and declined trades. */
export const signalTools: DeskToolHandlers = {
    async emit_signal(call, context, fallback) {
        // The shadow gate and the evidence check never stop a signal from being recorded.
        try {
            const { emitSignal } = await import('../../../signals/emitSignal');
            const { signalScorecard, signalCalibrationFor, signalDimensionsFor } = await import('../../../signals/signalTrackRecord');
            // A recorded signal is never changed, so what August knows about the moment has to be collected first: the
            // market's trend, whether the daily trend agrees, the trader's drawings and the skill that was read. What
            // can't be read stays unset.
            const argDirection = call.arguments?.direction === 'Short' ? 'Short' : 'Long';
            const argCoin = typeof call.arguments?.coin === 'string' && call.arguments.coin
                ? call.arguments.coin
                : (context.defaultSymbol ?? fallback);
            // Use the chart's candles and price only when the chart shows this signal's coin.
            const snapAtEmit = context.getChartSnapshot?.() ?? null;
            const chartIsSignalCoin = sameSymbol(snapAtEmit?.symbol ?? context.defaultSymbol, argCoin);
            // The price that the result is measured from: the live price of this coin, else its price from the exchange,
            // else none.
            let markAtEmit = liveMarkForSymbolOf(context, argCoin);
            if (markAtEmit === null) {
                const mi = await fetchMarkIndex(asSymbol(argCoin, fallback)).catch(() => null);
                markAtEmit = mi?.available && Number.isFinite(mi.markPrice) && mi.markPrice > 0 ? mi.markPrice : null;
            }
            let marketRegime: string | undefined;
            let htfAligned: boolean | undefined;
            try {
                const { trendBias } = await import('../../../trade/regime');
                const closes = chartIsSignalCoin ? (snapAtEmit?.evalCandles ?? []).map(c => c.close) : [];
                if (closes.length >= 30) marketRegime = trendBias(closes);
                const daily = snapAtEmit ? await fetchKlines(argCoin, '1d', 60) : [];
                if (daily.length >= 30) {
                    htfAligned = argDirection === 'Long'
                        ? trendBias(daily.map(k => k.close)) === 'bull'
                        : trendBias(daily.map(k => k.close)) === 'bear';
                }
            } catch {
                // Both stay unset.
            }
            const sigTarget = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
            if (!sigTarget.ok) return rejectedResult(call, `emit_signal rejected: ${sigTarget.error}`);
            const sigUser = sigTarget.username;
            const outcome = emitSignal(call.arguments, {
                defaultSymbol: context.defaultSymbol ?? fallback,
                markAtEmit,
                formingCandle: chartIsSignalCoin ? liveFormingCandleOf(context) : null,
                model: context.modelName,
                provider: context.providerId,
                user: sigUser,
                // A connected agent signs with its own name. Everything else is August's own desk.
                harness: typeof context.sessionId === 'string' && context.sessionId.startsWith('agent:') ? context.sessionId : 'desk',
                // Which part of the memory the model was given, to compare results later.
                ...(context.memoryRecipe ? { memoryRecipe: context.memoryRecipe } : {}),
                ...(Array.isArray(context.chartDrawings) ? { hadUserDrawings: context.chartDrawings.length > 0 } : {}),
                ...(marketRegime ? { marketRegime } : {}),
                ...(typeof htfAligned === 'boolean' ? { htfAligned } : {}),
                ...(() => {
                    const explicitSkill = typeof call.arguments?.skill_slug === 'string'
                        ? call.arguments.skill_slug.trim()
                        : typeof call.arguments?.skillSlug === 'string'
                            ? call.arguments.skillSlug.trim()
                            : '';
                    const latestRead = context.skillSlugsRead && context.skillSlugsRead.length > 0
                        ? context.skillSlugsRead[context.skillSlugsRead.length - 1]
                        : '';
                    const resolvedSkill = explicitSkill || latestRead;
                    return resolvedSkill ? { skillSlug: resolvedSkill } : {};
                })(),
            });
            if (!outcome.ok) {
                return rejectedResult(call, `emit_signal rejected: ${outcome.error}`);
            }
            const s = outcome.signal;
            // The same calculation as on the plan card, so both show the same ratio.
            const rr = plannedRiskReward({ entry: s.entry, stopLoss: s.stop, takeProfits: [s.target] });
            // What was learned from the last trade on this coin, for reference. None when it can't be read.
            let previousDiagnosis: DiagnosisBrief | null = null;
            try {
                const { latestDiagnosisBrief } = await import('../../../tracking/diagnosisBrief');
                const [diagRead, posRead] = await Promise.all([readDiagnoses(sigUser), readTrackedPositions(sigUser)]);
                previousDiagnosis = diagRead.ok && posRead.ok
                    ? latestDiagnosisBrief(diagRead.value, posRead.value, s.coin)
                    : null;
            } catch {
                previousDiagnosis = null;
            }
            return {
                toolCallId: call.id,
                name: call.name,
                ok: true,
                content: JSON.stringify({
                    recorded: true,
                    profile: sigUser,
                    id: s.id,
                    coin: s.coin,
                    direction: s.direction,
                    entry: s.entry,
                    stop: s.stop,
                    target: s.target,
                    rr: rr > 0 ? Number(rr.toFixed(2)) : null,
                    expiresAt: new Date(s.expiresAt).toISOString(),
                    promptVersion: s.promptVersion,
                    ...(s.trigger ? { trigger: s.trigger } : {}),
                    ...(s.conviction !== undefined ? { conviction: s.conviction } : {}),
                    // How past signals on this coin did against the base rate. `thin` means too few to judge.
                    scorecard: signalScorecard(s.coin),
                    ...(sigUser !== getActiveUsername() ? { scorecard: signalScorecard(s.coin, sigUser) } : {}),
                    // A connected agent also gets its own record.
                    ...(s.harness && s.harness !== 'desk' ? await (async () => {
                        const { signalTrackRecord } = await import('../../../signals/signalTrackRecord');
                        const own = signalTrackRecord({ harness: s.harness }, sigUser)[0];
                        return { yourRecord: own ? { harness: own.harness, emitted: own.emitted, fills: own.scorecard.fills, verdict: own.scorecard.thin ? 'unproven (thin sample)' : 'graded', hitRate: own.scorecard.hitRate, expectancyR: own.scorecard.expectancyR } : { harness: s.harness, verdict: 'unproven (no graded calls yet)' } };
                    })() : {}),
                    // Whether higher conviction has meant better results. Says `insufficient` until there is enough
                    // data.
                    calibration: signalCalibrationFor(s.coin, sigUser),
                    // The same signals grouped by skill, trend, daily agreement and drawings, with the size of each
                    // group.
                    dimensions: signalDimensionsFor(sigUser),
                    ...(previousDiagnosis ? { previousDiagnosis } : {}),
                    note: 'Recorded in Journal → Signals. It settles itself against the tape after expiry; do not call it a trade and do not promise an outcome. If scorecard.thin is true, the sample is too small to read — say that instead of claiming an edge. previousDiagnosis, when present, is this coin\'s last tracked post-mortem — reference only: adopt it, improve it, or reject it in your own read.',
                }),
                symbol: s.coin,
            };
        } catch (e) {
            return rejectedResult(call, `emit_signal rejected: ${e instanceof Error ? e.message : String(e)}`);
        }
    },

    async signal_list(call, context) {
        const [{ openSignalsReport }, { readSignals }] = await Promise.all([import('../../../signals/openSignals'), import('../../../signals/signalLedger')]);
        const sigTarget = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
        if (!sigTarget.ok) return rejectedResult(call, `signal_list rejected: ${sigTarget.error}`);
        const content = JSON.stringify({
            profile: sigTarget.username,
            ...openSignalsReport(readSignals(sigTarget.username), {
                harness: asString(call.arguments.harness).trim() || undefined,
                coin: asString(call.arguments.coin).trim() || undefined,
            }),
        });
        return { content };
    },

    async signal_track_record(call, context) {
        const { signalTrackRecord } = await import('../../../signals/signalTrackRecord');
        const harness = asString(call.arguments.harness).trim() || undefined;
        const coin = asString(call.arguments.coin).trim().toUpperCase() || undefined;
        const sigTarget = await resolveExistingTargetProfile(call.arguments.profile, context.profileUsername);
        if (!sigTarget.ok) return rejectedResult(call, `signal_track_record rejected: ${sigTarget.error}`);
        const records = signalTrackRecord({ harness, coin }, sigTarget.username);
        const content = JSON.stringify(records.length === 0
            ? { profile: sigTarget.username, records: [], note: `No signals on the ledger${harness ? ` for ${harness}` : ''}${coin ? ` on ${coin}` : ''} yet — every harness is unproven until its calls resolve.` }
            : {
                profile: sigTarget.username,
                records: records.map(r => ({
                    harness: r.harness,
                    emitted: r.emitted,
                    fills: r.scorecard.fills,
                    verdict: r.scorecard.thin ? 'unproven (thin sample)' : 'graded',
                    hitRate: r.scorecard.hitRate,
                    baseRate: r.scorecard.baseRate,
                    lift: r.scorecard.lift,
                    expectancyR: r.scorecard.expectancyR,
                    conviction: r.calibration,
                })),
            });
        return { content };
    },

    async decline_trade(call, context, fallback) {
        // Kept with its reason and levels, so that it can be checked later whether the trade would have worked.
        try {
            const { recordDecline } = await import('../../../trade/declineLog');
            // The coin, trend, session and skill are what later finds this skip as a similar case.
            const declineSymbol = String(call.arguments.symbol || context.defaultSymbol || fallback);
            let declineRegime: string | undefined;
            try {
                const sameCoin = !context.defaultSymbol
                    || declineSymbol.toUpperCase() === String(context.defaultSymbol).toUpperCase();
                const closes = sameCoin ? (context.getChartSnapshot?.()?.evalCandles ?? []).map(c => c.close) : [];
                if (closes.length >= 30) declineRegime = (await import('../../../trade/regime')).trendBias(closes);
            } catch { /* an unread regime stays unset, never guessed */ }
            const declineSkill = context.skillSlugsRead && context.skillSlugsRead.length > 0
                ? context.skillSlugsRead[context.skillSlugsRead.length - 1]
                : undefined;
            const record = recordDecline({
                symbol: declineSymbol,
                direction: call.arguments.direction,
                reason: call.arguments.reason,
                entry: call.arguments.entry,
                stopLoss: call.arguments.stopLoss,
                takeProfits: call.arguments.takeProfits,
                invalidation: call.arguments.invalidation,
                ...(declineRegime ? { regime: declineRegime } : {}),
                session: classifyUtcSession(Date.now()),
                ...(declineSkill ? { skillSlug: declineSkill } : {}),
                source: 'desk',
            });
            if (!record) {
                return rejectedResult(call, 'decline_trade rejected: a symbol and a reason are required, and the record must reach storage.');
            }
            const content = JSON.stringify({
                recorded: true,
                id: record.id,
                symbol: record.symbol,
                direction: record.direction,
                note: 'HOLD recorded. Nothing was presented and no journal row exists. In 12h the tape grades this skip — whether taking it would have worked — and it joins your record.',
            });
            return { content };
        } catch (err) {
            return rejectedResult(call, `decline_trade rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
    },
};
