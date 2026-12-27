import { getHarnessSettings } from '../../../../utils/harnessSettings';
import { coerceToolArguments, formatTypedRepairRejection, recordCoercionAudit } from '../../toolArgCoercionCore';
import { rejectedResult } from '../toolResults';
import { asString, asSymbol, importMarketTools } from '../internal';
import type { DeskToolHandlers } from '../types';

/** The plan calculator. */
export const tradeMathTools: DeskToolHandlers = {
    async trade_math(call, context, fallback) {
        const { args: tmArgs, coercions: tmCoercions } = coerceToolArguments('trade_math', call.arguments ?? {});
        recordCoercionAudit('trade_math', tmCoercions);
        // A misspelled direction is refused, never guessed.
        const dirRaw = asString(tmArgs.direction).toLowerCase();
        const dirWord = dirRaw === 'long' ? 'Long' : dirRaw === 'short' ? 'Short' : '';
        if (!dirWord) {
            const legacyLine = `trade_math rejected: direction must be "Long" or "Short" (case-insensitive); got "${asString(tmArgs.direction) || '—'}".`;
            return rejectedResult(call, `${legacyLine}\n${formatTypedRepairRejection({
                tool: 'trade_math',
                errorCode: 'invalid_direction',
                field: 'direction',
                expectedConstraint: 'direction must be "Long" or "Short" (case-insensitive)',
                repairHint: 'Pass direction: "Long" or "Short" and retry once.',
                autoRepairRemaining: 1,
                message: legacyLine,
            })}`);
        }
        const entryNum = Number(tmArgs.entry);
        const stopNum = Number(tmArgs.stop_loss);
        if (!Number.isFinite(entryNum) || entryNum <= 0 || !Number.isFinite(stopNum) || stopNum <= 0) {
            return rejectedResult(call, formatTypedRepairRejection({
                tool: 'trade_math',
                errorCode: 'invalid_price',
                field: !Number.isFinite(entryNum) || entryNum <= 0 ? 'entry' : 'stop_loss',
                expectedConstraint: 'entry and stop_loss must be positive finite numbers',
                repairHint: 'Pass positive finite numeric prices for entry and stop_loss and retry once.',
                autoRepairRemaining: 1,
                message: 'trade_math rejected: entry and stop_loss must be positive finite prices.',
            }));
        }
        const rawTps = Array.isArray(tmArgs.take_profits) ? tmArgs.take_profits.map((t: unknown) => Number(t)) : [];
        // One bad target refuses the call. Dropping it would hide a broken plan.
        if (rawTps.length === 0 || rawTps.some((t: number) => !Number.isFinite(t) || t <= 0)) {
            return rejectedResult(call, formatTypedRepairRejection({
                tool: 'trade_math',
                errorCode: 'invalid_take_profits',
                field: 'take_profits',
                expectedConstraint: 'take_profits must be a non-empty array of positive finite prices',
                repairHint: 'Pass at least one positive finite price in take_profits and retry once.',
                autoRepairRemaining: 1,
                message: 'trade_math rejected: every take_profit must be a positive finite price.',
            }));
        }
        const tps = rawTps;
        const invertedLong = dirWord === 'Long' && (stopNum >= entryNum || tps.some(tp => tp <= entryNum));
        const invertedShort = dirWord === 'Short' && (stopNum <= entryNum || tps.some(tp => tp >= entryNum));
        if (invertedLong || invertedShort) {
            return rejectedResult(call, formatTypedRepairRejection({
                tool: 'trade_math',
                errorCode: 'inverted_bracket',
                field: 'stop_loss/take_profits',
                expectedConstraint: dirWord === 'Long'
                    ? 'For Long, stop_loss < entry < every take_profit'
                    : 'For Short, every take_profit < entry < stop_loss',
                repairHint: dirWord === 'Long'
                    ? `Fix bracket so stop_loss (${stopNum}) < entry (${entryNum}) < take_profits (${tps.join(',')}) and retry once.`
                    : `Fix bracket so take_profits (${tps.join(',')}) < entry (${entryNum}) < stop_loss (${stopNum}) and retry once.`,
                autoRepairRemaining: 1,
                message: `trade_math rejected: inverted ${dirWord} bracket (entry=${entryNum}, stop_loss=${stopNum}, take_profits=[${tps.join(',')}]).`,
            }));
        }
        const tpWeights = Array.isArray(tmArgs.tp_weights)
            ? tmArgs.tp_weights.map((w: unknown) => Number(w)).filter((w: number) => Number.isFinite(w) && w > 0)
            : undefined;
        const explicitTf = asString(tmArgs.interval);
        const resolvedTf = explicitTf || context.chartInterval || '15m';
        const holdRaw = Number(tmArgs.expected_hold_hours);
        const expectedHoldHours = Number.isFinite(holdRaw) && holdRaw > 0 ? holdRaw : undefined;
        // The numbers in the call come first, then the trader's Settings. With no equity in either, no size is worked
        // out.
        const hs = getHarnessSettings();
        const argNum = (v: unknown): number | undefined => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : undefined);
        const equityArg = argNum(tmArgs.equity_usd);
        const equityUsd = equityArg ?? (hs.equityUsd > 0 ? hs.equityUsd : undefined);
        const fromSettings = equityArg === undefined && equityUsd !== undefined;
        const content = await (await importMarketTools()).runTradeMathTool(
            asSymbol(tmArgs.symbol, fallback),
            dirWord,
            entryNum,
            stopNum,
            tps,
            {
                tf: resolvedTf,
                symbolAssumed: !asString(tmArgs.symbol),
                tpWeights: tpWeights && tpWeights.length > 0 ? tpWeights : undefined,
                equityUsd,
                riskPercent: argNum(tmArgs.risk_percent) ?? (fromSettings ? hs.riskPercent : undefined),
                leverage: argNum(tmArgs.leverage) ?? (fromSettings ? hs.defaultLeverage : undefined),
                expectedHoldHours,
                ...(fromSettings ? { sizingNote: `sizing from the trader's Settings: equity ${hs.equityUsd} USD, risk ${hs.riskPercent}%, leverage ${hs.defaultLeverage}x` } : {}),
            },
        );
        return { content };
    },
};
